"""Completion of download requests, the "files ready" mail and the request downloader (step 3)."""
import asyncio

from api.services.download_request_service import (complete_ready_requests, queue_arrived_files, send_ready_mails,
                                                    sweep_once)
from api.services.email.base import EmailMessage, EmailSender
from ocadb.models import UserInDB
from ocadb.models.download_request import DownloadRequest, DownloadRequestState
from ocadb.models.download_script_event import DownloadScriptEvent
from ocadb.models.file import FITSFile
from tests.test_download_requests import _obs_with_files
from tests.test_download_requests_moderation import BASE, _cloud, _request, _state

FRONTEND = "https://ocadb.example"


class RecordingSender(EmailSender):
    def __init__(self, result=True, delay=0.0):
        self.outbox: list[EmailMessage] = []
        self.result = result
        self.delay = delay

    async def send(self, message):
        if self.delay:
            await asyncio.sleep(self.delay)
        self.outbox.append(message)
        return self.result


async def _store(*filenames):
    await FITSFile.get_motor_collection().update_many(
        {"filename": {"$in": list(filenames)}},
        {"$set": {"file_status.cloud.status": "stored", "file_status.cloud.ready": True}})


async def _approve(client, mod_headers, rid, filenames=None):
    body = {} if filenames is None else {"filenames": filenames}
    resp = await client.post(f"{BASE}/requests/{rid}/approve", json=body, headers=mod_headers)
    assert resp.status_code == 200


# --- completion ---

async def test_request_completes_when_all_files_stored(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "rdy_all", ["on_demand", "on_demand"])
    rid = await _request(client, auth_headers, [obs])
    await _approve(client, mod_headers, rid)

    await _store("rdy_all_0.fits")
    assert await complete_ready_requests() == []

    await _store("rdy_all_1.fits")
    assert await complete_ready_requests() == [rid]
    r = await _state(rid)
    assert r.state == DownloadRequestState.COMPLETE and r.completed_at is not None
    assert r.events[-1].type == "completed"


async def test_declined_files_do_not_block_completion(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "rdy_decl", ["on_demand", "on_demand"])
    rid = await _request(client, auth_headers, [obs])
    await _approve(client, mod_headers, rid, ["rdy_decl_0.fits"])

    await _store("rdy_decl_0.fits")

    assert await complete_ready_requests() == [rid]


async def test_observatory_only_file_keeps_request_waiting(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "rdy_obs", ["stored", "not_stored"])
    rid = await _request(client, auth_headers, [obs])
    assert (await _state(rid)).state == DownloadRequestState.PENDING
    await _approve(client, mod_headers, rid)

    assert await complete_ready_requests() == []
    assert (await _state(rid)).state == DownloadRequestState.APPROVED
    assert await _cloud("rdy_obs_1.fits") == "not_stored"


# --- files reaching CAMK after approval ---

async def _arrive(*filenames):
    """What sroca does when the hub gets a file the observatory registered: not_stored -> on_demand."""
    await FITSFile.get_motor_collection().update_many(
        {"filename": {"$in": list(filenames)}, "file_status.cloud.status": "not_stored"},
        {"$set": {"file_status.cloud.status": "on_demand"}})


async def test_approved_files_are_queued_when_they_reach_camk(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "arr_all", ["on_demand"] * 3 + ["not_stored"] * 3)
    rid = await _request(client, auth_headers, [obs])
    await _approve(client, mod_headers, rid)
    late = [f"arr_all_{i}.fits" for i in (3, 4, 5)]
    assert [await _cloud(f) for f in late] == ["not_stored"] * 3
    assert (await queue_arrived_files())["queued"] == {}

    await _store("arr_all_0.fits", "arr_all_1.fits", "arr_all_2.fits")
    await _arrive(*late)
    assert (await queue_arrived_files())["queued"] == {rid: late}

    files = await FITSFile.find({"filename": {"$in": late}}).to_list()
    assert {(f.file_status.cloud.status.value, f.approved_by) for f in files} == {("queued", "moduser")}
    await _store(*late)
    assert await complete_ready_requests() == [rid]


async def test_declined_late_file_is_not_queued_on_arrival(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "arr_decl", ["on_demand", "not_stored", "not_stored"])
    rid = await _request(client, auth_headers, [obs])
    await _approve(client, mod_headers, rid, ["arr_decl_0.fits", "arr_decl_1.fits"])
    assert (await _state(rid)).declined_filenames == ["arr_decl_2.fits"]

    await _arrive("arr_decl_1.fits", "arr_decl_2.fits")
    assert (await queue_arrived_files())["queued"] == {rid: ["arr_decl_1.fits"]}
    assert await _cloud("arr_decl_2.fits") == "on_demand"


async def test_arrival_approves_other_pending_requests_through_propagation(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "arr_prop", ["not_stored"])
    rid_1 = await _request(client, auth_headers, [obs])
    rid_2 = await _request(client, mod_headers, [obs])
    await _approve(client, mod_headers, rid_1)
    assert (await _state(rid_2)).state == DownloadRequestState.PENDING  # still undecided there

    await _arrive("arr_prop_0.fits")
    await queue_arrived_files()

    r2 = await _state(rid_2)
    assert r2.state == DownloadRequestState.APPROVED and r2.approved_by == f"auto (via {rid_1})"


async def test_auto_approved_request_with_undecided_files_goes_back_to_pending(client, auth_headers, regular_user):
    """Requests created before not_stored needed a decision were auto-approved; nobody
    approved their late files, so they return to the moderator instead of uploading."""
    obs = await _obs_with_files(client, auth_headers, "arr_auto", ["stored", "not_stored"])
    rid = await _request(client, auth_headers, [obs])
    await DownloadRequest.get_motor_collection().update_one(
        {"request_id": rid}, {"$set": {"state": "approved", "approved_by": "auto"}})

    await _arrive("arr_auto_1.fits")
    assert (await queue_arrived_files()) == {"queued": {}, "reopened": [rid]}

    r = await _state(rid)
    assert r.state == DownloadRequestState.PENDING and r.approved_by is None
    assert r.events[-1].type == "reopened"
    assert await _cloud("arr_auto_1.fits") == "on_demand"


async def test_pending_request_completes_through_other_approval(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "rdy_other", ["on_demand"])
    rid_1 = await _request(client, auth_headers, [obs])
    rid_2 = await _request(client, mod_headers, [obs])
    await _approve(client, mod_headers, rid_2)
    await _store("rdy_other_0.fits")

    assert sorted(await complete_ready_requests()) == sorted([rid_1, rid_2])


# --- the mail ---

async def _complete_request(client, auth_headers, mod_headers, obs_name, statuses=("on_demand",), approve=None):
    obs = await _obs_with_files(client, auth_headers, obs_name, list(statuses))
    rid = await _request(client, auth_headers, [obs])
    if (await _state(rid)).state == DownloadRequestState.PENDING:
        await _approve(client, mod_headers, rid, approve)
    r = await _state(rid)
    wanted = [f for f in r.filenames if f not in set(r.declined_filenames)]
    await _store(*wanted)
    return rid


async def test_ready_mail_sent_once_with_link(client, auth_headers, mod_headers, regular_user, moderator_user):
    rid = await _complete_request(client, auth_headers, mod_headers, "rdy_mail", ("on_demand", "on_demand"))
    sender = RecordingSender()

    result = await sweep_once(sender, FRONTEND, 5)

    assert result == {"queued": {}, "reopened": [], "completed": [rid], "mails_sent": [rid]}
    [mail] = sender.outbox
    assert mail.to == "test@example.com"
    assert rid in mail.subject
    assert "Hello Test User," in mail.text
    assert f"{FRONTEND}/?request={rid}&get=downloader\n(If the link doesn't open, copy it into your browser's address bar.)" in mail.text
    assert "1 observation (rdy_mail)" in mail.text
    assert "Files:    2" in mail.text
    assert "not approved" not in mail.text
    r = await _state(rid)
    assert r.mails["ready"].sent_at is not None and r.mails["ready"].attempts == 1

    assert (await sweep_once(sender, FRONTEND, 5))["mails_sent"] == []
    assert len(sender.outbox) == 1


async def test_ready_mail_lists_declined_files(client, auth_headers, mod_headers, regular_user, moderator_user):
    rid = await _complete_request(client, auth_headers, mod_headers, "rdy_mdecl", ("on_demand", "on_demand"),
                                  approve=["rdy_mdecl_0.fits"])
    sender = RecordingSender()

    await sweep_once(sender, FRONTEND, 5)

    [mail] = sender.outbox
    assert "Files:    1" in mail.text
    assert "1 file was not approved for upload to the cloud and is not included:" in mail.text
    assert "  - rdy_mdecl_1.fits" in mail.text


async def test_legacy_request_gets_no_mail(client, auth_headers, mod_headers, regular_user, moderator_user):
    rid = await _complete_request(client, auth_headers, mod_headers, "rdy_legacy")
    await DownloadRequest.get_motor_collection().update_one({"request_id": rid}, {"$set": {"legacy": True}})
    sender = RecordingSender()

    await sweep_once(sender, FRONTEND, 5)

    assert sender.outbox == []


async def test_owner_without_email_is_skipped_without_using_attempts(client, auth_headers, mod_headers, regular_user, moderator_user):
    rid = await _complete_request(client, auth_headers, mod_headers, "rdy_noemail")
    await UserInDB.get_motor_collection().update_one({"username": "testuser"}, {"$unset": {"email": ""}})
    sender = RecordingSender()

    await sweep_once(sender, FRONTEND, 5)

    assert sender.outbox == []
    r = await _state(rid)
    assert r.mails["ready"].attempts == 0 and r.mails["ready"].last_error == "owner has no email"

    # a moderator adds the email later: the next sweep sends it
    await UserInDB.get_motor_collection().update_one({"username": "testuser"}, {"$set": {"email": "late@example.com"}})
    await sweep_once(sender, FRONTEND, 5)
    assert [m.to for m in sender.outbox] == ["late@example.com"]


async def test_failed_send_is_retried_up_to_the_cap(client, auth_headers, mod_headers, regular_user, moderator_user):
    rid = await _complete_request(client, auth_headers, mod_headers, "rdy_fail")
    failing = RecordingSender(result=False)

    for _ in range(4):
        await sweep_once(failing, FRONTEND, 3)

    assert len(failing.outbox) == 3
    r = await _state(rid)
    assert r.mails["ready"].sent_at is None
    assert r.mails["ready"].attempts == 3 and r.mails["ready"].last_error == "send failed"


async def test_concurrent_sweeps_send_once(client, auth_headers, mod_headers, regular_user, moderator_user):
    """Two API workers sweeping at the same time must not both send the mail."""
    await _complete_request(client, auth_headers, mod_headers, "rdy_race")
    await complete_ready_requests()
    sender = RecordingSender(delay=0.05)

    await asyncio.gather(send_ready_mails(sender, FRONTEND, 5), send_ready_mails(sender, FRONTEND, 5))

    assert len(sender.outbox) == 1


# --- the request downloader ---

async def test_owner_gets_request_script_without_declined_files(client, auth_headers, mod_headers, regular_user, moderator_user):
    rid = await _complete_request(client, auth_headers, mod_headers, "rdy_script", ("on_demand", "on_demand"),
                                  approve=["rdy_script_0.fits"])

    resp = await client.get(f"{BASE}/requests/{rid}/script", headers=auth_headers)

    assert resp.status_code == 200
    assert f"download_{rid}.sh" in resp.headers["content-disposition"]
    assert b"rdy_script_0.fits" in resp.content
    assert b"rdy_script_1.fits" not in resp.content
    event = await DownloadScriptEvent.find_one(DownloadScriptEvent.request_id == rid)
    assert event.username == "testuser" and event.script_username == "testuser"
    assert event.filenames == ["rdy_script_0.fits"]


async def test_request_script_for_moderator_but_not_other_users(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "rdy_perm", ["on_demand"])
    rid = await _request(client, mod_headers, [obs])  # owned by the moderator

    assert (await client.get(f"{BASE}/requests/{rid}/script", headers=auth_headers)).status_code == 404

    rid_user = await _request(client, auth_headers, [obs])
    resp = await client.get(f"{BASE}/requests/{rid_user}/script", headers=mod_headers)
    assert resp.status_code == 200
    assert resp.headers["X-Download-Request-State"] == "pending"
