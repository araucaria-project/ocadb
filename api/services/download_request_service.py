"""Creating DownloadRequests (step 1 of the download requests plan).

A request groups the files a user asked for so a moderator can approve their upload
to the cloud, and so the owner can be mailed once all of them are stored there.
Approval is derived from file statuses: a request needs a moderator only while one of
its files still waits for an upload decision (on_demand / requested, or not_stored: not at
CAMK yet, approved in advance). Approving a request approves all its non-declined files,
including those not at CAMK yet; the sweeper queues them when they arrive.
"""
import asyncio
import logging
import secrets
from datetime import datetime, timedelta, timezone
from typing import List, Optional

from pymongo.errors import DuplicateKeyError

from ocadb.models import UserInDB
from ocadb.models.download_request import DownloadRequest, DownloadRequestEvent, DownloadRequestState
from ocadb.models.file import FITSFile, StorageStatusType

log = logging.getLogger(__name__)

# Cloud statuses that count as "in the cloud" for readiness. One place, so a planned
# `removed` status (files written off after an unrecoverable sroca error) can join it.
SETTLED_CLOUD_STATUSES = frozenset({StorageStatusType.STORED.value})

# Cloud statuses that still wait for a moderator's upload decision. A request holding
# any of these is pending; otherwise there is nothing left to approve.
AWAITING_APPROVAL_CLOUD_STATUSES = frozenset({
    StorageStatusType.ON_DEMAND.value,
    StorageStatusType.REQUESTED.value,
})

# Statuses a moderator decides about. not_stored (only at the observatory) is approved in
# advance: its request stays pending until a moderator approves or declines it, and an
# approved request's not_stored files are queued once they reach CAMK (on_demand).
DECISION_CLOUD_STATUSES = AWAITING_APPROVAL_CLOUD_STATUSES | {StorageStatusType.NOT_STORED.value}

_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
_REQUEST_ID_LENGTH = 5
_REQUEST_ID_ATTEMPTS = 8


def new_request_id() -> str:
    return "R-" + "".join(secrets.choice(_CROCKFORD) for _ in range(_REQUEST_ID_LENGTH))


async def cloud_statuses(filenames: List[str]) -> dict[str, Optional[str]]:
    """filename -> cloud status value (None for a file missing its status)."""
    if not filenames:
        return {}
    docs = await FITSFile.get_motor_collection().find(
        {"filename": {"$in": filenames}},
        {"filename": 1, "file_status.cloud.status": 1, "_id": 0},
    ).to_list(length=None)
    return {
        d["filename"]: ((d.get("file_status") or {}).get("cloud") or {}).get("status")
        for d in docs
    }


async def resolve_owner(requester: UserInDB | object, requested_owner: Optional[str]) -> str:
    """The request's owner (who gets the mails). Only a moderator may make a request for
    someone else, and only for an existing user; otherwise it is the requester's own."""
    username = requester.username
    if not requested_owner or requested_owner == username or not getattr(requester, "moderator", False):
        return username
    other = await UserInDB.find_one(UserInDB.username == requested_owner)
    return other.username if other else username


async def create_download_request(
        *,
        owner: str,
        created_by: str,
        obs_ids: List[str],
        include_calibration: bool,
        file_types: Optional[List[str]],
        filenames: List[str],
) -> Optional[DownloadRequest]:
    """Create a request for `filenames`, or return None when every file is already in the
    cloud (it has been pre-approved; nothing to wait for or mail about).

    Call after FITSFile.request_cloud_uploads, so on_demand files are already requested.
    """
    statuses = await cloud_statuses(filenames)
    if filenames and all(statuses.get(f) in SETTLED_CLOUD_STATUSES for f in filenames):
        return None

    now = datetime.now(timezone.utc)
    needs_moderator = any(statuses.get(f) in DECISION_CLOUD_STATUSES for f in filenames)
    events = [DownloadRequestEvent(type="created", at=now, by=created_by)]
    fields = dict(
        owner=owner,
        created_by=created_by,
        created_at=now,
        obs_ids=list(obs_ids),
        include_calibration=include_calibration,
        file_types=file_types,
        filenames=list(filenames),
    )
    if needs_moderator:
        fields["state"] = DownloadRequestState.PENDING
    else:
        # Every file is already approved (queued or further), or in trouble (deleted /
        # corrupted): nothing for a moderator to decide.
        fields.update(state=DownloadRequestState.APPROVED, approved_by="auto", approved_at=now)
        events.append(DownloadRequestEvent(type="approved", at=now, by="auto"))
    fields["events"] = events

    for _ in range(_REQUEST_ID_ATTEMPTS):
        request = DownloadRequest(request_id=new_request_id(), **fields)
        try:
            await request.insert()
            return request
        except DuplicateKeyError:
            log.info("Download request id %s collided, retrying", request.request_id)
    raise RuntimeError("Could not allocate a unique download request id")


async def owner_email(owner: str) -> Optional[str]:
    user = await UserInDB.find_one(UserInDB.username == owner)
    return user.email if user else None


# ── Moderator view: summaries, details, approval (step 2) ─────────────────────

class ApprovalConflict(Exception):
    """The request is no longer pending (another moderator acted on it first)."""


OPEN_STATES = (DownloadRequestState.PENDING, DownloadRequestState.APPROVED)
IN_FLIGHT_CLOUD_STATUSES = frozenset({
    StorageStatusType.QUEUED.value,
    StorageStatusType.SCHEDULED.value,
    StorageStatusType.STORING.value,
})
NOT_AT_HUB_CLOUD_STATUSES = frozenset({StorageStatusType.NOT_STORED.value})
PROBLEM_CLOUD_STATUSES = frozenset({StorageStatusType.DELETED.value, StorageStatusType.CORRUPTED.value})


async def file_details(filenames: List[str]) -> dict[str, dict]:
    """filename -> the few FITSFile fields the moderator view shows."""
    if not filenames:
        return {}
    docs = await FITSFile.get_motor_collection().find(
        {"filename": {"$in": filenames}},
        {"filename": 1, "file_class": 1, "image_type": 1, "filesize": 1, "obs_name": 1,
         "file_status.cloud.status": 1, "approved_by": 1, "_id": 0},
    ).to_list(length=None)
    out = {}
    for d in docs:
        out[d["filename"]] = {
            "file_class": d.get("file_class"),
            "image_type": d.get("image_type"),
            "filesize": d.get("filesize"),
            "obs_name": d.get("obs_name"),
            "cloud_status": ((d.get("file_status") or {}).get("cloud") or {}).get("status"),
            "approved_by": d.get("approved_by"),
        }
    return out


def _counts(request: DownloadRequest, details: dict[str, dict]) -> dict:
    declined = set(request.declined_filenames)
    counts = {"total": len(request.filenames), "in_cloud": 0, "in_flight": 0, "awaiting": 0,
              "not_at_hub": 0, "problem": 0, "declined": 0, "missing": 0, "awaiting_bytes": 0}
    for name in request.filenames:
        d = details.get(name)
        if name in declined:
            counts["declined"] += 1
        elif d is None:
            counts["missing"] += 1
        elif d["cloud_status"] in SETTLED_CLOUD_STATUSES:
            counts["in_cloud"] += 1
        elif d["cloud_status"] in IN_FLIGHT_CLOUD_STATUSES:
            counts["in_flight"] += 1
        elif d["cloud_status"] in AWAITING_APPROVAL_CLOUD_STATUSES:
            counts["awaiting"] += 1
            counts["awaiting_bytes"] += d.get("filesize") or 0
        elif d["cloud_status"] in NOT_AT_HUB_CLOUD_STATUSES:
            counts["not_at_hub"] += 1
        else:
            counts["problem"] += 1
    return counts


async def _users_by_name(usernames: set[str]) -> dict[str, UserInDB]:
    if not usernames:
        return {}
    users = await UserInDB.find({"username": {"$in": list(usernames)}}).to_list()
    return {u.username: u for u in users}


async def observation_names(obs_ids: set[str]) -> dict[str, str]:
    from beanie import PydanticObjectId
    from ocadb.models import Observation
    ids = []
    for oid in obs_ids:
        try:
            ids.append(PydanticObjectId(oid))
        except Exception:
            continue
    if not ids:
        return {}
    docs = await Observation.get_motor_collection().find(
        {"_id": {"$in": ids}}, {"obs_name": 1}).to_list(length=None)
    return {str(d["_id"]): d.get("obs_name") for d in docs}


async def summarize(requests: List[DownloadRequest]) -> List[dict]:
    """List rows for the moderator view, with per-request file counts and overlaps."""
    all_files = {f for r in requests for f in r.filenames}
    details = await file_details(list(all_files))
    users = await _users_by_name({r.owner for r in requests} | {r.created_by for r in requests})
    obs_names = await observation_names({o for r in requests for o in r.obs_ids})

    # Overlap: other open requests sharing a file still awaiting a decision
    open_requests = await DownloadRequest.find({"state": {"$in": [s.value for s in OPEN_STATES]}}).to_list()
    rows = []
    for r in requests:
        awaiting = {f for f in r.filenames
                    if (details.get(f) or {}).get("cloud_status") in DECISION_CLOUD_STATUSES}
        overlaps = sorted(o.request_id for o in open_requests
                          if o.request_id != r.request_id and awaiting & set(o.filenames))
        rows.append(_row(r, details, users, obs_names, overlaps))
    return rows


def _row(r: DownloadRequest, details, users, obs_names, overlaps) -> dict:
    owner = users.get(r.owner)
    return {
        "request_id": r.request_id,
        "state": r.state.value,
        "legacy": r.legacy,
        "owner": r.owner,
        "owner_full_name": owner.full_name if owner else None,
        "owner_email": owner.email if owner else None,
        "created_by": r.created_by,
        "created_at": r.created_at,
        "approved_by": r.approved_by,
        "approved_at": r.approved_at,
        "completed_at": r.completed_at,
        "declined_by": r.declined_by,
        "declined_at": r.declined_at,
        "obs_ids": r.obs_ids,
        "obs_names": [obs_names.get(o) or o for o in r.obs_ids],
        "include_calibration": r.include_calibration,
        "file_types": r.file_types,
        "counts": _counts(r, details),
        "overlaps": overlaps,
    }


async def request_detail(request: DownloadRequest) -> dict:
    [row] = await summarize([request])
    details = await file_details(request.filenames)
    declined = set(request.declined_filenames)
    others = await DownloadRequest.find({
        "state": DownloadRequestState.PENDING.value,
        "request_id": {"$ne": request.request_id},
        "filenames": {"$in": request.filenames},
    }).to_list()
    files = []
    for name in request.filenames:
        d = details.get(name) or {}
        status = d.get("cloud_status")
        files.append({
            "filename": name,
            "obs_name": d.get("obs_name"),
            "file_class": d.get("file_class"),
            "image_type": d.get("image_type"),
            "filesize": d.get("filesize"),
            "cloud_status": status,
            "declined": name in declined,
            "approvable": (request.state == DownloadRequestState.PENDING
                           and name not in declined and status in DECISION_CLOUD_STATUSES),
            "held_by": sorted(o.request_id for o in others if name in o.filenames),
        })
    row["files"] = files
    row["events"] = [e.model_dump() for e in request.events]
    return row


async def approve_request(request: DownloadRequest, approve: Optional[List[str]], moderator: str) -> DownloadRequest:
    """Approve a pending request. `approve` lists the files to approve; None means every
    file awaiting a decision. Approved files at CAMK are queued for upload now; approved
    files not at CAMK yet (not_stored) are queued by the sweeper when they arrive. Files
    left out are declined: they go back to on_demand unless another pending request holds
    them (its moderator decides), and are excluded from this request's readiness. All
    files left out = the whole request is declined.

    Afterwards, other pending requests with nothing left to approve become approved
    ("when it's in the cloud, it's been pre-approved").
    """
    now = datetime.now(timezone.utc)
    statuses = await cloud_statuses(request.filenames)
    already_declined = set(request.declined_filenames)
    awaiting = {f for f in request.filenames
                if f not in already_declined and statuses.get(f) in DECISION_CLOUD_STATUSES}
    to_approve = awaiting if approve is None else awaiting & set(approve)
    to_decline = awaiting - to_approve
    whole_decline = bool(awaiting) and not to_approve

    # Claim the transition first so two moderators can't both act on the request.
    if whole_decline:
        update = {"state": DownloadRequestState.DECLINED.value, "declined_by": moderator, "declined_at": now}
        event = DownloadRequestEvent(type="declined", at=now, by=moderator)
    else:
        update = {"state": DownloadRequestState.APPROVED.value, "approved_by": moderator, "approved_at": now}
        event = DownloadRequestEvent(type="approved", at=now, by=moderator)
    result = await DownloadRequest.get_motor_collection().update_one(
        {"_id": request.id, "state": DownloadRequestState.PENDING.value},
        {"$set": update,
         "$addToSet": {"declined_filenames": {"$each": sorted(to_decline)}},
         "$push": {"events": event.model_dump()}},
    )
    if result.modified_count == 0:
        raise ApprovalConflict(request.request_id)

    if to_approve:
        await _queue_files(to_approve, moderator, now)
    if to_decline:
        await _release_declined(to_decline, exclude=request.request_id)
    if to_approve:
        await propagate_approval(to_approve, via=request.request_id)
    return await DownloadRequest.find_one(DownloadRequest.request_id == request.request_id)


async def _queue_files(filenames: set[str], approved_by: str, now: datetime) -> int:
    """Queue for upload those of `filenames` that are at CAMK and awaiting approval
    (others, e.g. not_stored, are left as they are). Returns how many were queued."""
    result = await FITSFile.get_motor_collection().update_many(
        {"filename": {"$in": sorted(filenames)},
         "file_status.cloud.status": {"$in": sorted(AWAITING_APPROVAL_CLOUD_STATUSES)}},
        {"$set": {"file_status.cloud.status": StorageStatusType.QUEUED.value,
                  "file_status.cloud.check_needed": True,
                  "approved_by": approved_by, "approved_at": now.replace(tzinfo=None),
                  "updated_at": now.replace(tzinfo=None)}},
    )
    return result.modified_count


async def decline_request(request: DownloadRequest, moderator: str, reason: Optional[str] = None) -> DownloadRequest:
    """Decline a whole pending request: none of its files get uploaded for it. Files
    awaiting approval go back to on_demand unless another pending request holds them."""
    now = datetime.now(timezone.utc)
    statuses = await cloud_statuses(request.filenames)
    already_declined = set(request.declined_filenames)
    awaiting = {f for f in request.filenames
                if f not in already_declined and statuses.get(f) in DECISION_CLOUD_STATUSES}
    result = await DownloadRequest.get_motor_collection().update_one(
        {"_id": request.id, "state": DownloadRequestState.PENDING.value},
        {"$set": {"state": DownloadRequestState.DECLINED.value, "declined_by": moderator,
                  "declined_at": now, "decline_reason": reason or None},
         "$addToSet": {"declined_filenames": {"$each": sorted(awaiting)}},
         "$push": {"events": DownloadRequestEvent(type="declined", at=now, by=moderator).model_dump()}},
    )
    if result.modified_count == 0:
        raise ApprovalConflict(request.request_id)
    if awaiting:
        await _release_declined(awaiting, exclude=request.request_id)
    return await DownloadRequest.find_one(DownloadRequest.request_id == request.request_id)


async def _release_declined(filenames: set[str], exclude: str) -> None:
    """Declined files go back to on_demand, except those another pending request still
    holds (that request's moderator decides about them)."""
    held = await _held_by_other_pending(filenames, exclude=exclude)
    release = sorted(filenames - held)
    if not release:
        return
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    await FITSFile.get_motor_collection().update_many(
        {"filename": {"$in": release}, "file_status.cloud.status": StorageStatusType.REQUESTED.value},
        {"$set": {"file_status.cloud.status": StorageStatusType.ON_DEMAND.value,
                  "file_status.cloud.check_needed": True, "updated_at": now}},
    )


async def _held_by_other_pending(filenames: set[str], exclude: str) -> set[str]:
    others = await DownloadRequest.find({
        "state": DownloadRequestState.PENDING.value,
        "request_id": {"$ne": exclude},
        "filenames": {"$in": sorted(filenames)},
    }).to_list()
    return {f for o in others for f in o.filenames if f in filenames}


async def propagate_approval(approved: set[str], via: str) -> List[str]:
    """Pending requests holding any of `approved` that now have nothing left to approve
    become approved, attributed to the request whose approval covered them."""
    now = datetime.now(timezone.utc)
    by = f"auto (via {via})"
    candidates = await DownloadRequest.find({
        "state": DownloadRequestState.PENDING.value,
        "filenames": {"$in": sorted(approved)},
    }).to_list()
    flipped = []
    for r in candidates:
        statuses = await cloud_statuses(r.filenames)
        declined = set(r.declined_filenames)
        if any(statuses.get(f) in DECISION_CLOUD_STATUSES for f in r.filenames if f not in declined):
            continue
        result = await DownloadRequest.get_motor_collection().update_one(
            {"_id": r.id, "state": DownloadRequestState.PENDING.value},
            {"$set": {"state": DownloadRequestState.APPROVED.value, "approved_by": by, "approved_at": now},
             "$push": {"events": DownloadRequestEvent(type="approved", at=now, by=by).model_dump()}},
        )
        if result.modified_count:
            flipped.append(r.request_id)
    return flipped


# ── Completion and the "files ready" mail (step 3) ─────────────────────────────

# A claim older than this is considered abandoned (process died mid-send) and retried.
MAIL_CLAIM_STALE_AFTER = timedelta(minutes=10)
# Complete requests older than this no longer get a first mail (e.g. owner without email).
MAIL_GIVE_UP_AFTER = timedelta(days=30)
_MAIL_LIST_LIMIT = 20


async def complete_ready_requests() -> List[str]:
    """Open requests whose files (minus declined ones) are all stored in the cloud become
    complete. A pending request can complete too, through other requests' approvals."""
    open_requests = await DownloadRequest.find({"state": {"$in": [s.value for s in OPEN_STATES]}}).to_list()
    if not open_requests:
        return []
    statuses = await cloud_statuses(list({f for r in open_requests for f in r.filenames}))
    now = datetime.now(timezone.utc)
    completed = []
    for r in open_requests:
        declined = set(r.declined_filenames)
        wanted = [f for f in r.filenames if f not in declined]
        if not all(statuses.get(f) in SETTLED_CLOUD_STATUSES for f in wanted):
            continue
        result = await DownloadRequest.get_motor_collection().update_one(
            {"_id": r.id, "state": r.state.value},
            {"$set": {"state": DownloadRequestState.COMPLETE.value, "completed_at": now},
             "$push": {"events": DownloadRequestEvent(type="completed", at=now, by="auto").model_dump()}},
        )
        if result.modified_count:
            completed.append(r.request_id)
    if completed:
        log.info("Download requests complete: %s", ", ".join(completed))
    return completed


def downloader_link(frontend_url: str, request_id: str) -> str:
    return f"{frontend_url.rstrip('/')}/?request={request_id}&get=downloader"


def _human_bytes(n: int) -> str:
    units = ["B", "kB", "MB", "GB", "TB"]
    value, i = float(n), 0
    while value >= 1000 and i < len(units) - 1:
        value /= 1000
        i += 1
    return f"{value:.1f} {units[i]}" if i else f"{int(value)} B"


async def ready_message(request: DownloadRequest, owner: UserInDB, frontend_url: str) -> "EmailMessage":
    from api.services.email import EmailMessage

    declined = [f for f in request.filenames if f in set(request.declined_filenames)]
    ready = [f for f in request.filenames if f not in set(request.declined_filenames)]
    details = await file_details(ready)
    size = sum((details.get(f) or {}).get("filesize") or 0 for f in ready)
    obs_names = await observation_names(set(request.obs_ids))
    names = [obs_names.get(o) or o for o in request.obs_ids]

    n_obs = len(names)
    shown = ", ".join(names[:5]) + (f" and {n_obs - 5} more" if n_obs > 5 else "")
    contents = f"{n_obs} observation{'s' if n_obs != 1 else ''}" + (f" ({shown})" if names else "")
    contents += " · " + (", ".join(request.file_types) if request.file_types else "all file types")
    if request.include_calibration:
        contents += " · with calibration files"

    lines = [
        f"Hello {owner.full_name or owner.username},",
        "",
        f"All files of your download request {request.request_id} are now in the cloud and ready to download.",
        "",
        f"Request:  {request.request_id}, made {request.created_at:%Y-%m-%d %H:%M} UTC"
        + (f" by {request.created_by} for you" if request.created_by != request.owner else ""),
        f"Contents: {contents}",
        f"Files:    {len(ready)}" + (f" ({_human_bytes(size)})" if size else ""),
        "",
    ]
    if declined:
        lines += [
            f"{len(declined)} file{'s were' if len(declined) != 1 else ' was'} not approved for upload "
            "to the cloud and {} not included:".format("are" if len(declined) != 1 else "is"),
            *[f"  - {f}" for f in declined[:_MAIL_LIST_LIMIT]],
            *([f"  ... and {len(declined) - _MAIL_LIST_LIMIT} more"] if len(declined) > _MAIL_LIST_LIMIT else []),
            "",
        ]
    lines += [
        "Get the downloader script for this request (you will be asked to log in if needed):",
        downloader_link(frontend_url, request.request_id),
        "(If the link doesn't open, copy it into your browser's address bar.)",
        "",
        "Run it in the directory where you want the files. Files already in that directory",
        "are skipped, so you can also re-run it after an earlier download.",
        "",
        f"Your Araucaria ID is: {owner.username}",
        "",
        "OCADB",
    ]
    return EmailMessage(
        to=owner.email,
        subject=f"OCADB: your files are ready to download ({request.request_id})",
        text="\n".join(lines) + "\n",
    )


async def send_ready_mails(sender, frontend_url: str, max_attempts: int) -> List[str]:
    """Send the "files ready" mail for complete, non-legacy requests that haven't had it.

    Each mail is claimed atomically first (safe with several API workers); a failed send
    is retried on later sweeps up to max_attempts. An owner without an email is skipped
    without using up an attempt (a moderator may add one later)."""
    collection = DownloadRequest.get_motor_collection()
    sent = []
    skipped_no_email: set = set()
    while True:
        now = datetime.now(timezone.utc)
        doc = await collection.find_one_and_update(
            {
                "state": DownloadRequestState.COMPLETE.value,
                "legacy": {"$ne": True},
                "completed_at": {"$gte": now - MAIL_GIVE_UP_AFTER},
                "request_id": {"$nin": sorted(skipped_no_email)},
                "mails.ready.sent_at": None,
                "mails.ready.suppressed": {"$ne": True},
                "mails.ready.attempts": {"$not": {"$gte": max_attempts}},
                "$or": [{"mails.ready.claimed_at": None},
                        {"mails.ready.claimed_at": {"$lt": now - MAIL_CLAIM_STALE_AFTER}}],
            },
            {"$set": {"mails.ready.claimed_at": now}, "$inc": {"mails.ready.attempts": 1}},
        )
        if doc is None:
            return sent
        request = DownloadRequest.model_validate(doc)
        owner = await UserInDB.find_one(UserInDB.username == request.owner)
        if owner is None or not owner.email:
            await collection.update_one({"_id": request.id}, {
                "$set": {"mails.ready.claimed_at": None, "mails.ready.last_error": "owner has no email"},
                "$inc": {"mails.ready.attempts": -1}})
            skipped_no_email.add(request.request_id)
            continue
        try:
            ok = await sender.send(await ready_message(request, owner, frontend_url)) is not False
            error = None if ok else "send failed"
        except Exception as e:  # a sender must not break the sweep
            log.exception("Sending the ready mail for %s failed", request.request_id)
            ok, error = False, str(e)
        update = {"mails.ready.claimed_at": None, "mails.ready.last_error": error}
        if ok:
            update["mails.ready.sent_at"] = datetime.now(timezone.utc)
            sent.append(request.request_id)
        await collection.update_one({"_id": request.id}, {"$set": update})


def _approved_by_moderator(approved_by: Optional[str]) -> bool:
    return bool(approved_by) and not approved_by.startswith("auto")


async def queue_arrived_files() -> dict:
    """Act on files that reached CAMK after their request was approved.

    - A moderator-approved request approved its files in advance: those now at CAMK and
      awaiting approval (on_demand / requested) are queued for upload, credited to that
      moderator, and other pending requests left with nothing to decide become approved.
    - A request approved automatically never had a moderator look at it. If it holds
      files needing a decision (only possible for requests created before not_stored
      counted as one), it goes back to pending.
    """
    approved = await DownloadRequest.find({"state": DownloadRequestState.APPROVED.value}).to_list()
    if not approved:
        return {"queued": {}, "reopened": []}
    statuses = await cloud_statuses(list({f for r in approved for f in r.filenames}))
    now = datetime.now(timezone.utc)
    queued: dict[str, List[str]] = {}
    reopened: List[str] = []
    for r in approved:
        declined = set(r.declined_filenames)
        wanted = [f for f in r.filenames if f not in declined]
        if _approved_by_moderator(r.approved_by):
            arrived = {f for f in wanted if statuses.get(f) in AWAITING_APPROVAL_CLOUD_STATUSES}
            if not arrived:
                continue
            await _queue_files(arrived, r.approved_by, now)
            for f in arrived:
                statuses[f] = StorageStatusType.QUEUED.value
            queued[r.request_id] = sorted(arrived)
            await propagate_approval(arrived, via=r.request_id)
        elif any(statuses.get(f) in DECISION_CLOUD_STATUSES for f in wanted):
            result = await DownloadRequest.get_motor_collection().update_one(
                {"_id": r.id, "state": DownloadRequestState.APPROVED.value},
                {"$set": {"state": DownloadRequestState.PENDING.value, "approved_by": None, "approved_at": None},
                 "$push": {"events": DownloadRequestEvent(type="reopened", at=now, by="auto").model_dump()}},
            )
            if result.modified_count:
                reopened.append(r.request_id)
    if queued:
        log.info("Queued files that reached CAMK for approved requests: %s", queued)
    if reopened:
        log.info("Download requests back to pending (files need a decision): %s", ", ".join(reopened))
    return {"queued": queued, "reopened": reopened}


async def sweep_once(sender, frontend_url: str, max_attempts: int) -> dict:
    arrivals = await queue_arrived_files()
    completed = await complete_ready_requests()
    sent = await send_ready_mails(sender, frontend_url, max_attempts)
    return {**arrivals, "completed": completed, "mails_sent": sent}


async def run_sweeper(interval_seconds: int, sender, frontend_url: str, max_attempts: int) -> None:
    """Background loop started from the API lifespan; cancelled on shutdown."""
    log.info("Download request sweeper running every %ss", interval_seconds)
    while True:
        try:
            await sweep_once(sender, frontend_url, max_attempts)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("Download request sweep failed")
        await asyncio.sleep(interval_seconds)


def render_downloader(filenames: List[str], username: str) -> str:
    """The downloader shell script for `filenames`, talking to the configured public API."""
    from ocafitsfiles import render_download_script
    from api.config import Settings

    api = Settings().PUBLIC_API_URL.rstrip("/")
    return render_download_script("\n".join(filenames), username=username,
                                  api_endpoint=f"{api}/api/v1/files/by-file-name",
                                  auth_endpoint=f"{api}/api/v1/auth/plaintoken/")
