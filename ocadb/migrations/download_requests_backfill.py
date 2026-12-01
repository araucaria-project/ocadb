"""
One-time backfill: turn files still REQUESTED from before DownloadRequests existed into
legacy DownloadRequests, so moderators can approve them in the Download requests view
(the old per-observation APPROVE UPLOADS is gone). Same shape as the other migrations
here; triggered by the remote migration endpoint in api/routers/downloads.py.

Single pass, idempotent: files already held by any open request are skipped, so re-runs
only pick up what's left. Grouping is per requester and per UTC day of their (earliest)
request, from FITSFile.upload_requests. Legacy requests never send mails.
"""
from collections import defaultdict
from datetime import datetime, timezone
from typing import Awaitable, Callable, Optional

from pymongo.errors import DuplicateKeyError

from api.services.download_request_service import new_request_id, OPEN_STATES
from ocadb.models.download_request import DownloadRequest, DownloadRequestEvent, DownloadRequestState, MailState
from ocadb.models.file import FITSFile, StorageStatusType

ProgressCallback = Optional[Callable[[dict], Awaitable[None]]]

UNKNOWN_REQUESTER = "(unknown)"


async def run_pass1(dry_run: bool, on_progress: ProgressCallback = None) -> dict:
    collection = FITSFile.get_motor_collection()
    requested = await collection.find(
        {"file_status.cloud.status": StorageStatusType.REQUESTED.value},
        {"filename": 1, "observation_id": 1, "upload_requests": 1, "_id": 0},
    ).to_list(length=None)

    open_requests = await DownloadRequest.find({"state": {"$in": [s.value for s in OPEN_STATES]}}).to_list()
    covered = {f for r in open_requests for f in r.filenames}

    # (requester, day) -> {filenames, obs_ids, first requested_at}
    groups: dict = defaultdict(lambda: {"filenames": set(), "obs_ids": set(), "first": None})
    skipped = 0
    for doc in requested:
        name = doc["filename"]
        if name in covered:
            skipped += 1
            continue
        entries = doc.get("upload_requests") or [{"requested_by": UNKNOWN_REQUESTER, "requested_at": None}]
        # One request per requester: their earliest ask decides the day
        earliest: dict = {}
        for e in entries:
            who = e.get("requested_by") or UNKNOWN_REQUESTER
            at = e.get("requested_at")
            if who not in earliest or (at and (earliest[who] is None or at < earliest[who])):
                earliest[who] = at
        for who, at in earliest.items():
            day = at.date().isoformat() if at else "unknown"
            g = groups[(who, day)]
            g["filenames"].add(name)
            if doc.get("observation_id"):
                g["obs_ids"].add(str(doc["observation_id"]))
            if at and (g["first"] is None or at < g["first"]):
                g["first"] = at

    created = []
    for (who, day), g in sorted(groups.items(), key=lambda kv: (kv[1]["first"] or datetime.min, kv[0])):
        created_at = (g["first"] or datetime.now(timezone.utc).replace(tzinfo=None)).replace(tzinfo=timezone.utc)
        if dry_run:
            created.append({"owner": who, "day": day, "files": len(g["filenames"])})
            continue
        fields = dict(
            owner=who, created_by=who, created_at=created_at,
            obs_ids=sorted(g["obs_ids"]), include_calibration=False, file_types=None,
            filenames=sorted(g["filenames"]),
            state=DownloadRequestState.PENDING, legacy=True,
            events=[DownloadRequestEvent(type="created", at=created_at, by="backfill")],
            mails={"ready": MailState(suppressed=True)},
        )
        for _ in range(8):
            request = DownloadRequest(request_id=new_request_id(), **fields)
            try:
                await request.insert()
                break
            except DuplicateKeyError:
                continue
        else:
            raise RuntimeError("Could not allocate a unique download request id")
        created.append({"request_id": request.request_id, "owner": who, "day": day, "files": len(g["filenames"])})
        if on_progress:
            await on_progress({"pass": 1, "dry_run": dry_run, "created": len(created)})

    result = {"pass": 1, "dry_run": dry_run, "requested_files": len(requested),
              "skipped_already_covered": skipped, "requests": created}
    if on_progress:
        await on_progress(result)
    return result
