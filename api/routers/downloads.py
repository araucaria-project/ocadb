"""Moderator view of download requests (step 2 of the download requests plan).

A moderator approves uploads to the cloud per request, optionally only some files;
see api/services/download_request_service.py for the rules.
"""
import asyncio
import logging
from datetime import datetime, timezone
from typing import Annotated, List, Literal, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from fastapi.responses import Response

from api.services.auth_service import AuthService
from api.services.download_request_service import (
    ApprovalConflict, observation_names, approve_request, decline_request, render_downloader, request_detail,
    summarize,
)
from ocadb.database import Connection
from ocadb.migrations.download_requests_backfill import run_pass1 as run_backfill_pass1
from ocadb.models.download_request import DownloadRequest, DownloadRequestState
from ocadb.models.download_script_event import DownloadScriptEvent

log = logging.getLogger(__name__)

router = APIRouter(prefix="/downloads", tags=["downloads"])

# Tabs of the moderator view. "in_progress" = approved, not complete yet.
Tab = Literal["pending", "in_progress", "complete", "declined", "all"]
_TAB_STATES = {
    "pending": [DownloadRequestState.PENDING],
    "in_progress": [DownloadRequestState.APPROVED],
    "complete": [DownloadRequestState.COMPLETE],
    "declined": [DownloadRequestState.DECLINED, DownloadRequestState.CANCELLED],
}
_LIST_LIMIT = 200


@router.get("/requests", response_description="List download requests for the moderator view")
async def list_requests(
        moderator: Annotated[str, Depends(AuthService.require_moderator)],
        tab: Tab = "pending",
        limit: Annotated[int, Query(ge=1, le=_LIST_LIMIT)] = _LIST_LIMIT,
):
    """Pending requests come oldest first (a queue); every other tab newest first."""
    query = {} if tab == "all" else {"state": {"$in": [s.value for s in _TAB_STATES[tab]]}}
    order = "+created_at" if tab == "pending" else "-created_at"
    requests = await DownloadRequest.find(query).sort(order).limit(limit).to_list()
    return {"tab": tab, "requests": await summarize(requests)}


@router.get("/requests/counts", response_description="Request counts per tab (the top-bar badge uses pending)")
async def request_counts(moderator: Annotated[str, Depends(AuthService.require_moderator)]):
    collection = DownloadRequest.get_motor_collection()
    by_state = {d["_id"]: d["n"] async for d in collection.aggregate(
        [{"$group": {"_id": "$state", "n": {"$sum": 1}}}])}
    return {
        tab: sum(by_state.get(s.value, 0) for s in states) for tab, states in _TAB_STATES.items()
    } | {"all": sum(by_state.values())}


async def _get_or_404(request_id: str) -> DownloadRequest:
    request = await DownloadRequest.find_one(DownloadRequest.request_id == request_id)
    if request is None:
        raise HTTPException(status_code=404, detail=f"Download request {request_id} not found")
    return request


@router.get("/requests/{request_id}", response_description="One request with its files")
async def get_request(request_id: str, moderator: Annotated[str, Depends(AuthService.require_moderator)]):
    return await request_detail(await _get_or_404(request_id))


@router.post("/requests/{request_id}/approve", response_description="Approve a request, optionally only some files")
async def approve(
        request_id: str,
        moderator: Annotated[str, Depends(AuthService.require_moderator)],
        filenames: Annotated[Optional[List[str]], Body(embed=True)] = None,
):
    """`filenames`: the files to queue for upload; omitted = all files awaiting approval.
    Awaiting files left out are declined (back to on_demand unless another pending
    request holds them). Leaving every awaiting file out declines the whole request."""
    request = await _get_or_404(request_id)
    if request.state != DownloadRequestState.PENDING:
        raise HTTPException(status_code=409, detail=f"{request_id} is {request.state.value}, not pending")
    try:
        updated = await approve_request(request, filenames, moderator)
    except ApprovalConflict:
        raise HTTPException(status_code=409, detail=f"{request_id} was already handled by someone else")
    return await request_detail(updated)


@router.get("/requests/{request_id}/script", response_description="Downloader script for one request")
async def request_script(request_id: str, token: Annotated[str, Depends(AuthService.validate_token)]):
    """The downloader for a request's files (minus declined ones), as linked from the
    "files ready" mail. For the request's owner and for moderators; anyone else gets 404,
    so request ids can't be probed. The script authenticates as the owner when run."""
    user = await AuthService.user_from_token(token)
    request = await DownloadRequest.find_one(DownloadRequest.request_id == request_id)
    if request is None or (request.owner != user.username and not user.moderator):
        raise HTTPException(status_code=404, detail=f"Download request {request_id} not found")

    declined = set(request.declined_filenames)
    filenames = [f for f in request.filenames if f not in declined]
    script = render_downloader(filenames, request.owner)
    obs_names = await observation_names(set(request.obs_ids))
    await DownloadScriptEvent(
        username=user.username,
        requested_at=datetime.now(timezone.utc),
        obs_ids=request.obs_ids,
        obs_names=[obs_names.get(o) or o for o in request.obs_ids],
        include_calibration=request.include_calibration,
        file_types=request.file_types,
        filenames=filenames,
        file_count=len(filenames),
        script_username=request.owner,
        request_id=request.request_id,
    ).insert()
    return Response(content=script, media_type="text/x-shellscript", headers={
        "Content-Disposition": f"attachment; filename=download_{request.request_id}.sh",
        "X-Download-Request-Id": request.request_id,
        "X-Download-Request-State": request.state.value,
    })


@router.post("/requests/approve", response_description="Approve several requests whole")
async def bulk_approve(
        moderator: Annotated[str, Depends(AuthService.require_moderator)],
        request_ids: Annotated[List[str], Body(embed=True)],
):
    approved, skipped = [], []
    for request_id in request_ids:
        request = await DownloadRequest.find_one(DownloadRequest.request_id == request_id)
        if request is None or request.state != DownloadRequestState.PENDING:
            skipped.append(request_id)
            continue
        try:
            await approve_request(request, None, moderator)
            approved.append(request_id)
        except ApprovalConflict:
            skipped.append(request_id)
    return {"approved": approved, "skipped": skipped}


@router.post("/requests/decline", response_description="Decline several requests whole")
async def bulk_decline(
        moderator: Annotated[str, Depends(AuthService.require_moderator)],
        request_ids: Annotated[List[str], Body(embed=True)],
        reason: Annotated[Optional[str], Body(embed=True)] = None,
):
    """Declines pending requests; their files awaiting approval go back to on_demand
    unless another pending request holds them. Non-pending ids are skipped."""
    declined, skipped = [], []
    for request_id in request_ids:
        request = await DownloadRequest.find_one(DownloadRequest.request_id == request_id)
        if request is None or request.state != DownloadRequestState.PENDING:
            skipped.append(request_id)
            continue
        try:
            await decline_request(request, moderator, reason)
            declined.append(request_id)
        except ApprovalConflict:
            skipped.append(request_id)
    return {"declined": declined, "skipped": skipped}


# --- One-time backfill of legacy requests (ocadb/migrations/download_requests_backfill.py) ---
# Same shape as the migrations in observations_v2.py: Mongo-persisted job state,
# moderator-gated, dry run by default.

_BACKFILL_JOB_ID = "download_requests_backfill"


def _jobs():
    return Connection().database["migration_jobs"]


async def _run_backfill(apply: bool) -> None:
    jobs = _jobs()

    async def persist_progress(progress: dict) -> None:
        await jobs.update_one({"_id": _BACKFILL_JOB_ID}, {"$set": {"status": "running", "progress": progress}})

    try:
        result = await run_backfill_pass1(dry_run=not apply, on_progress=persist_progress)
        await jobs.update_one({"_id": _BACKFILL_JOB_ID}, {"$set": {
            "status": "done", "apply": apply, "pass1": result, "finished_at": datetime.utcnow().isoformat()}})
    except Exception as e:
        log.exception("download requests backfill failed")
        await jobs.update_one({"_id": _BACKFILL_JOB_ID}, {"$set": {
            "status": "failed", "error": str(e), "finished_at": datetime.utcnow().isoformat()}})


@router.post("/migrate-legacy-requests", status_code=status.HTTP_202_ACCEPTED,
             response_description="Start the legacy download requests backfill in the background")
async def migrate_legacy_requests(
        moderator: Annotated[str, Depends(AuthService.require_moderator)],
        apply: bool = False,
        force: bool = False,
):
    """Create legacy requests (no mails) for files still REQUESTED from before requests
    existed. Dry run by default; apply=true writes. Safe to re-run: files already in an
    open request are skipped. force=true overrides a stale "running" status."""
    jobs = _jobs()
    existing = await jobs.find_one({"_id": _BACKFILL_JOB_ID})
    if existing is not None and existing.get("status") == "running" and not force:
        raise HTTPException(status_code=409, detail="backfill already running (pass force=true to override)")
    await jobs.update_one(
        {"_id": _BACKFILL_JOB_ID},
        {"$set": {"status": "running", "apply": apply, "started_at": datetime.utcnow().isoformat(),
                  "started_by": moderator, "progress": None}},
        upsert=True,
    )
    asyncio.create_task(_run_backfill(apply))
    return {"status": "accepted", "apply": apply,
            "message": "Backfill started. Poll /downloads/migrate-legacy-requests/status for progress."}


@router.get("/migrate-legacy-requests/status", response_description="Legacy requests backfill job status")
async def migrate_legacy_requests_status(moderator: Annotated[str, Depends(AuthService.require_moderator)]):
    job = await _jobs().find_one({"_id": _BACKFILL_JOB_ID})
    if job is None:
        return {"status": "never_run"}
    job.pop("_id", None)
    return job
