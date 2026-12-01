"""DownloadRequest creation by request-files and download-script (step 1)."""
import re

from tests.conftest import make_fits_header
from tests.test_api_observations import make_obs_payload
from ocadb.models.download_request import DownloadRequest, DownloadRequestState
from ocadb.models.download_script_event import DownloadScriptEvent


def _file(filename, obs_name, cloud_status):
    return {
        "filename": filename,
        "file_class": "raw",
        "obs_name": obs_name,
        "file_status": {
            "observatory": {"ready": True, "check_needed": False, "status": "stored"},
            "hub": {"ready": True, "check_needed": False, "status": "stored"},
            "cloud": {"ready": cloud_status == "stored", "check_needed": False, "status": cloud_status},
        },
        "fits_header": make_fits_header().model_dump(by_alias=True),
        "access_tags": [],
        "source_filenames": [],
    }


async def _obs_with_files(client, headers, obs_name, cloud_statuses):
    resp = await client.post("/api/v2/observations/", json=make_obs_payload(obs_name=obs_name), headers=headers)
    obs_id = resp.json()["_id"]
    for i, status in enumerate(cloud_statuses):
        payload = _file(f"{obs_name}_{i}.fits", obs_name, status)
        assert (await client.post("/api/v2/files/", json=payload, headers=headers)).status_code == 201
    return obs_id


async def _request_files(client, headers, obs_id):
    resp = await client.post("/api/v2/observations/request-files",
                             json={"obs_ids": [obs_id], "include_calibration": False, "file_types": ["raw"]},
                             headers=headers)
    assert resp.status_code == 200
    return resp.json()


async def test_request_files_creates_pending_request(client, auth_headers, regular_user):
    obs_id = await _obs_with_files(client, auth_headers, "dr_pending", ["on_demand", "stored"])

    body = await _request_files(client, auth_headers, obs_id)

    assert re.fullmatch(r"R-[0-9A-HJKMNP-TV-Z]{5}", body["request_id"])
    assert body["request_state"] == "pending"
    assert body["notify_email"] == "test@example.com"
    request = await DownloadRequest.find_one(DownloadRequest.request_id == body["request_id"])
    assert request.owner == request.created_by == "testuser"
    assert request.state == DownloadRequestState.PENDING
    assert request.obs_ids == [obs_id]
    assert request.file_types == ["raw"]
    # the whole set is frozen, including the file already in the cloud
    assert sorted(request.filenames) == ["dr_pending_0.fits", "dr_pending_1.fits"]
    assert [e.type for e in request.events] == ["created"]
    assert request.approved_by is None


async def test_request_files_all_in_cloud_creates_no_request(client, auth_headers, regular_user):
    obs_id = await _obs_with_files(client, auth_headers, "dr_stored", ["stored", "stored"])

    body = await _request_files(client, auth_headers, obs_id)

    assert body["request_id"] is None
    assert body["notify_email"] is None
    assert await DownloadRequest.count() == 0


async def test_request_files_already_approved_is_auto_approved(client, auth_headers, regular_user):
    """Files queued/scheduled/storing are approved but not in the cloud yet: the user gets
    a request (and later the mail), but no moderator has anything to decide."""
    obs_id = await _obs_with_files(client, auth_headers, "dr_queued", ["queued", "storing", "stored"])

    body = await _request_files(client, auth_headers, obs_id)

    assert body["request_state"] == "approved"
    request = await DownloadRequest.find_one(DownloadRequest.request_id == body["request_id"])
    assert request.approved_by == "auto"
    assert request.approved_at is not None
    assert [e.type for e in request.events] == ["created", "approved"]


async def test_request_files_observatory_only_does_not_need_moderator(client, auth_headers, regular_user):
    """Observatory-only files can't be approved yet; they don't hold the request in pending."""
    obs_id = await _obs_with_files(client, auth_headers, "dr_obs_only", ["not_stored"])

    body = await _request_files(client, auth_headers, obs_id)

    assert body["request_state"] == "approved"


async def test_request_files_without_email_still_creates_request(client, auth_headers, regular_user):
    regular_user.email = None
    await regular_user.replace()
    obs_id = await _obs_with_files(client, auth_headers, "dr_no_email", ["on_demand"])

    body = await _request_files(client, auth_headers, obs_id)

    assert body["request_id"] is not None
    assert body["notify_email"] is None


async def _download_script(client, headers, obs_id, username=None):
    payload = {"obs_ids": [obs_id], "include_calibration": False, "file_types": None}
    if username:
        payload["username"] = username
    resp = await client.post("/api/v2/observations/download-script", json=payload, headers=headers)
    assert resp.status_code == 200
    return resp


async def test_download_script_creates_request_and_links_event(client, auth_headers, regular_user):
    obs_id = await _obs_with_files(client, auth_headers, "dr_script", ["on_demand"])

    resp = await _download_script(client, auth_headers, obs_id)

    request_id = resp.headers["X-Download-Request-Id"]
    assert resp.headers["X-Download-Request-State"] == "pending"
    assert resp.headers["X-Download-Request-Notify-Email"] == "test@example.com"
    request = await DownloadRequest.find_one(DownloadRequest.request_id == request_id)
    assert request.owner == "testuser"
    assert request.state == DownloadRequestState.PENDING
    event = await DownloadScriptEvent.find_one(DownloadScriptEvent.username == "testuser")
    assert event.request_id == request_id


async def test_download_script_all_in_cloud_has_no_request_header(client, auth_headers, regular_user):
    obs_id = await _obs_with_files(client, auth_headers, "dr_script_stored", ["stored"])

    resp = await _download_script(client, auth_headers, obs_id)

    assert "X-Download-Request-Id" not in resp.headers
    assert await DownloadRequest.count() == 0
    event = await DownloadScriptEvent.find_one(DownloadScriptEvent.username == "testuser")
    assert event.request_id is None


async def test_download_script_for_user_by_moderator_is_owned_by_that_user(
        client, auth_headers, mod_headers, regular_user, moderator_user):
    obs_id = await _obs_with_files(client, auth_headers, "dr_for_user", ["on_demand"])

    resp = await _download_script(client, mod_headers, obs_id, username="testuser")

    request = await DownloadRequest.find_one(DownloadRequest.request_id == resp.headers["X-Download-Request-Id"])
    assert request.owner == "testuser"
    assert request.created_by == "moduser"
    assert resp.headers["X-Download-Request-Notify-Email"] == "test@example.com"


async def test_download_script_for_other_user_by_regular_user_stays_own(
        client, auth_headers, regular_user, moderator_user):
    """A non-moderator can't make someone else the owner (and so their mail recipient)."""
    obs_id = await _obs_with_files(client, auth_headers, "dr_not_mod", ["on_demand"])

    resp = await _download_script(client, auth_headers, obs_id, username="moduser")

    request = await DownloadRequest.find_one(DownloadRequest.request_id == resp.headers["X-Download-Request-Id"])
    assert request.owner == "testuser"


async def test_download_script_for_unknown_user_falls_back_to_requester(
        client, auth_headers, mod_headers, regular_user, moderator_user):
    obs_id = await _obs_with_files(client, auth_headers, "dr_unknown", ["on_demand"])

    resp = await _download_script(client, mod_headers, obs_id, username="nobody")

    request = await DownloadRequest.find_one(DownloadRequest.request_id == resp.headers["X-Download-Request-Id"])
    assert request.owner == "moduser"
