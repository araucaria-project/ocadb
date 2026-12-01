from datetime import datetime
from enum import Enum
from typing import Dict, List, Optional

from beanie import Document
from pydantic import BaseModel, Field
import pymongo
from pymongo import IndexModel


class DownloadRequestState(str, Enum):
    """pending: some files still wait for a moderator's upload approval.
    approved: nothing is left to approve; files are on their way to the cloud.
    complete: every file (minus declined ones) is stored in the cloud.
    declined / cancelled: closed without completing (mechanisms come later)."""
    PENDING = "pending"
    APPROVED = "approved"
    COMPLETE = "complete"
    DECLINED = "declined"
    CANCELLED = "cancelled"


class DownloadRequestEvent(BaseModel):
    type: str  # created, approved, completed, declined, cancelled, reopened
    at: datetime
    by: Optional[str] = None  # username, or "auto" / "auto (via R-…)" for derived transitions


class MailState(BaseModel):
    """Delivery state of one mail kind on a request (replaces a separate outbox)."""
    sent_at: Optional[datetime] = None
    attempts: int = 0
    last_error: Optional[str] = None
    claimed_at: Optional[datetime] = None
    # Set for requests that must never send this mail (e.g. legacy requests from the backfill)
    suppressed: bool = False


class DownloadRequest(Document):
    """A user's request for a set of files to be made downloadable from the cloud.

    Local to ocadb (not part of the shared datamodels contract). sroca never sees it:
    uploads stay per file (FITSFile cloud status); a request only groups files for
    moderator approval and for the "files ready" mail to the owner.
    """
    request_id: str = Field(..., description="Short public id, e.g. R-7KQ2M")
    owner: str = Field(..., description="Username the files are for; receives the mails")
    created_by: str = Field(..., description="Username that made the request (a moderator may request for someone)")
    created_at: datetime

    # The selection, as sent by the dialog, so the request can be shown/repeated
    obs_ids: List[str] = Field(default_factory=list)
    include_calibration: bool = False
    file_types: Optional[List[str]] = None

    # Frozen at creation: the whole resolved set, including files already in the cloud
    filenames: List[str] = Field(default_factory=list)

    state: DownloadRequestState = DownloadRequestState.PENDING
    approved_by: Optional[str] = None
    approved_at: Optional[datetime] = None

    # Files a moderator deselected at (partial) approval; excluded from readiness
    declined_filenames: List[str] = Field(default_factory=list)
    declined_by: Optional[str] = None
    declined_at: Optional[datetime] = None
    decline_reason: Optional[str] = None

    completed_at: Optional[datetime] = None

    # Requests created by the one-time backfill from FITSFile.upload_requests
    legacy: bool = False

    events: List[DownloadRequestEvent] = Field(default_factory=list)
    mails: Dict[str, MailState] = Field(default_factory=dict)

    class Settings:
        name = "download_requests"
        indexes = [
            IndexModel([("request_id", pymongo.ASCENDING)], unique=True),
            IndexModel([("state", pymongo.ASCENDING), ("created_at", pymongo.ASCENDING)]),
            IndexModel([("owner", pymongo.ASCENDING), ("created_at", pymongo.DESCENDING)]),
            # "Which open requests hold this file?" — approval propagation and completion
            IndexModel([("filenames", pymongo.ASCENDING)]),
        ]


document_models = [DownloadRequest]
