"""Moderator view of download requests: listing, approval (whole/partial/bulk),
propagation to overlapping requests, and the legacy backfill (step 2)."""
import asyncio
from datetime import datetime

from ocadb.models.download_request import DownloadRequest, DownloadRequestState
from ocadb.models.file import FITSFile
from tests.test_download_requests import _obs_with_files

BASE = "/api/v2/downloads"


async def _request(client, headers, obs_ids, file_types=None):
    resp = await client.post("/api/v2/observations/request-files",
                             json={"obs_ids": obs_ids, "include_calibration": False, "file_types": file_types},
                             headers=headers)
    assert resp.status_code == 200
    return resp.json()["request_id"]


async def _cloud(filename):
    f = await FITSFile.find_one(FITSFile.filename == filename)
    return f.file_status.cloud.status.value


async def _state(request_id):
    r = await DownloadRequest.find_one(DownloadRequest.request_id == request_id)
    return r


# --- auth ---

async def test_endpoints_require_moderator(client, auth_headers, regular_user):
    for method, url in [("get", f"{BASE}/requests"), ("get", f"{BASE}/requests/counts"),
                        ("get", f"{BASE}/requests/R-XXXXX"), ("post", f"{BASE}/requests/R-XXXXX/approve"),
                        ("post", f"{BASE}/requests/approve"), ("post", f"{BASE}/requests/decline")]:
        resp = await getattr(client, method)(url, headers=auth_headers)
        assert resp.status_code == 403, url


# --- listing ---

async def test_list_and_counts(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs_a = await _obs_with_files(client, auth_headers, "mod_list_a", ["on_demand", "stored", "not_stored"])
    obs_b = await _obs_with_files(client, auth_headers, "mod_list_b", ["queued"])
    rid_a = await _request(client, auth_headers, [obs_a])
    rid_b = await _request(client, auth_headers, [obs_b])

    counts = (await client.get(f"{BASE}/requests/counts", headers=mod_headers)).json()
    assert counts["pending"] == 1 and counts["in_progress"] == 1 and counts["all"] == 2

    rows = (await client.get(f"{BASE}/requests?tab=pending", headers=mod_headers)).json()["requests"]
    assert [r["request_id"] for r in rows] == [rid_a]
    row = rows[0]
    assert row["owner"] == "testuser" and row["owner_full_name"] == "Test User"
    assert row["obs_names"] == ["mod_list_a"]
    c = row["counts"]
    assert (c["total"], c["awaiting"], c["in_cloud"], c["not_at_hub"]) == (3, 1, 1, 1)

    rows = (await client.get(f"{BASE}/requests?tab=in_progress", headers=mod_headers)).json()["requests"]
    assert [r["request_id"] for r in rows] == [rid_b]


async def test_detail_lists_files_with_approvable_flags(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "mod_detail", ["on_demand", "stored", "not_stored"])
    rid = await _request(client, auth_headers, [obs])

    detail = (await client.get(f"{BASE}/requests/{rid}", headers=mod_headers)).json()
    files = {f["filename"]: f for f in detail["files"]}
    assert files["mod_detail_0.fits"]["approvable"] is True
    assert files["mod_detail_0.fits"]["cloud_status"] == "requested"
    assert files["mod_detail_1.fits"]["approvable"] is False  # already in the cloud
    assert files["mod_detail_2.fits"]["approvable"] is True  # observatory only: approve in advance
    assert [e["type"] for e in detail["events"]] == ["created"]


async def test_unknown_request_is_404(client, mod_headers, moderator_user):
    assert (await client.get(f"{BASE}/requests/R-NOPE0", headers=mod_headers)).status_code == 404


# --- approval ---

async def test_approve_whole_request_queues_files(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "mod_whole", ["on_demand", "on_demand"])
    rid = await _request(client, auth_headers, [obs])

    resp = await client.post(f"{BASE}/requests/{rid}/approve", json={}, headers=mod_headers)

    assert resp.status_code == 200
    assert resp.json()["state"] == "approved"
    assert await _cloud("mod_whole_0.fits") == "queued"
    assert await _cloud("mod_whole_1.fits") == "queued"
    r = await _state(rid)
    assert r.approved_by == "moduser" and r.declined_filenames == []


async def test_partial_approval_declines_rest_back_to_on_demand(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "mod_partial", ["on_demand", "on_demand"])
    rid = await _request(client, auth_headers, [obs])

    resp = await client.post(f"{BASE}/requests/{rid}/approve",
                             json={"filenames": ["mod_partial_0.fits"]}, headers=mod_headers)

    assert resp.status_code == 200
    assert await _cloud("mod_partial_0.fits") == "queued"
    assert await _cloud("mod_partial_1.fits") == "on_demand"
    r = await _state(rid)
    assert r.state == DownloadRequestState.APPROVED
    assert r.declined_filenames == ["mod_partial_1.fits"]
    assert resp.json()["counts"]["declined"] == 1


async def test_unchecking_everything_declines_request(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "mod_decline", ["on_demand"])
    rid = await _request(client, auth_headers, [obs])

    resp = await client.post(f"{BASE}/requests/{rid}/approve", json={"filenames": []}, headers=mod_headers)

    assert resp.json()["state"] == "declined"
    assert await _cloud("mod_decline_0.fits") == "on_demand"
    r = await _state(rid)
    assert r.declined_by == "moduser"


async def test_declined_file_held_by_other_pending_request_stays_requested(
        client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "mod_held", ["on_demand"])
    rid_1 = await _request(client, auth_headers, [obs])
    rid_2 = await _request(client, mod_headers, [obs])  # another user wants the same file

    await client.post(f"{BASE}/requests/{rid_1}/approve", json={"filenames": []}, headers=mod_headers)

    assert await _cloud("mod_held_0.fits") == "requested"
    assert (await _state(rid_2)).state == DownloadRequestState.PENDING


async def test_approval_propagates_to_fully_covered_requests(client, auth_headers, mod_headers, regular_user, moderator_user):
    """When a file is approved it is approved for every request holding it; a request
    with nothing left to approve becomes approved, one with more files stays pending."""
    obs_shared = await _obs_with_files(client, auth_headers, "mod_shared", ["on_demand"])
    obs_extra = await _obs_with_files(client, auth_headers, "mod_extra", ["on_demand"])
    rid_main = await _request(client, auth_headers, [obs_shared])
    rid_covered = await _request(client, mod_headers, [obs_shared])
    rid_partial = await _request(client, mod_headers, [obs_shared, obs_extra])

    await client.post(f"{BASE}/requests/{rid_main}/approve", json={}, headers=mod_headers)

    covered = await _state(rid_covered)
    assert covered.state == DownloadRequestState.APPROVED
    assert covered.approved_by == f"auto (via {rid_main})"
    assert (await _state(rid_partial)).state == DownloadRequestState.PENDING
    detail = (await client.get(f"{BASE}/requests/{rid_partial}", headers=mod_headers)).json()
    files = {f["filename"]: f for f in detail["files"]}
    assert files["mod_shared_0.fits"]["approvable"] is False  # already queued, locked
    assert files["mod_extra_0.fits"]["approvable"] is True


async def test_approving_non_pending_request_is_409(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "mod_twice", ["on_demand"])
    rid = await _request(client, auth_headers, [obs])
    await client.post(f"{BASE}/requests/{rid}/approve", json={}, headers=mod_headers)

    resp = await client.post(f"{BASE}/requests/{rid}/approve", json={}, headers=mod_headers)
    assert resp.status_code == 409


async def test_bulk_approve(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs_1 = await _obs_with_files(client, auth_headers, "mod_bulk_1", ["on_demand"])
    obs_2 = await _obs_with_files(client, auth_headers, "mod_bulk_2", ["on_demand"])
    rid_1 = await _request(client, auth_headers, [obs_1])
    rid_2 = await _request(client, auth_headers, [obs_2])

    resp = await client.post(f"{BASE}/requests/approve",
                             json={"request_ids": [rid_1, rid_2, "R-NOPE0"]}, headers=mod_headers)

    assert resp.json() == {"approved": [rid_1, rid_2], "skipped": ["R-NOPE0"]}
    assert await _cloud("mod_bulk_1_0.fits") == "queued"
    assert await _cloud("mod_bulk_2_0.fits") == "queued"


async def test_bulk_decline(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs_1 = await _obs_with_files(client, auth_headers, "mod_bdec_1", ["on_demand", "stored"])
    obs_shared = await _obs_with_files(client, auth_headers, "mod_bdec_s", ["on_demand"])
    rid_1 = await _request(client, auth_headers, [obs_1])
    rid_2 = await _request(client, auth_headers, [obs_shared])
    rid_other = await _request(client, mod_headers, [obs_shared])
    await client.post(f"{BASE}/requests/{rid_other}/approve", json={}, headers=mod_headers)

    resp = await client.post(f"{BASE}/requests/decline",
                             json={"request_ids": [rid_1, rid_2, rid_other], "reason": "not needed"},
                             headers=mod_headers)

    # rid_2 was auto-approved when the other request's approval covered its only file
    assert resp.json() == {"declined": [rid_1], "skipped": [rid_2, rid_other]}
    assert (await _state(rid_2)).state == DownloadRequestState.APPROVED
    r1 = await _state(rid_1)
    assert r1.state == DownloadRequestState.DECLINED and r1.declined_by == "moduser"
    assert r1.decline_reason == "not needed"
    assert r1.declined_filenames == ["mod_bdec_1_0.fits"]  # the stored file isn't "declined"
    assert await _cloud("mod_bdec_1_0.fits") == "on_demand"
    assert await _cloud("mod_bdec_1_1.fits") == "stored"
    assert await _cloud("mod_bdec_s_0.fits") == "queued"  # approved through the other request


async def test_bulk_decline_keeps_file_held_by_other_pending(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "mod_bdec_held", ["on_demand"])
    rid_1 = await _request(client, auth_headers, [obs])
    rid_2 = await _request(client, mod_headers, [obs])

    await client.post(f"{BASE}/requests/decline", json={"request_ids": [rid_1]}, headers=mod_headers)

    assert await _cloud("mod_bdec_held_0.fits") == "requested"
    assert (await _state(rid_2)).state == DownloadRequestState.PENDING


# --- legacy backfill ---

async def _wait_backfill(client, headers):
    for _ in range(50):
        job = (await client.get(f"{BASE}/migrate-legacy-requests/status", headers=headers)).json()
        if job.get("status") in ("done", "failed"):
            return job
        await asyncio.sleep(0.1)
    raise AssertionError("backfill did not finish")


async def test_backfill_creates_legacy_requests_without_mail(client, auth_headers, mod_headers, regular_user, moderator_user):
    obs = await _obs_with_files(client, auth_headers, "mod_legacy", ["requested", "requested", "on_demand"])
    day1, day2 = datetime(2026, 11, 1, 10), datetime(2026, 11, 2, 10)
    col = FITSFile.get_motor_collection()
    await col.update_one({"filename": "mod_legacy_0.fits"},
                         {"$set": {"upload_requests": [{"requested_by": "alice", "requested_at": day1},
                                                       {"requested_by": "bob", "requested_at": day1}]}})
    await col.update_one({"filename": "mod_legacy_1.fits"},
                         {"$set": {"upload_requests": [{"requested_by": "alice", "requested_at": day2}]}})

    # dry run writes nothing
    await client.post(f"{BASE}/migrate-legacy-requests", headers=mod_headers)
    job = await _wait_backfill(client, mod_headers)
    assert job["status"] == "done" and len(job["pass1"]["requests"]) == 3
    assert await DownloadRequest.count() == 0

    await client.post(f"{BASE}/migrate-legacy-requests?apply=true", headers=mod_headers)
    await _wait_backfill(client, mod_headers)
    requests = await DownloadRequest.find_all().to_list()
    got = sorted((r.owner, tuple(r.filenames)) for r in requests)
    assert got == [("alice", ("mod_legacy_0.fits",)), ("alice", ("mod_legacy_1.fits",)),
                   ("bob", ("mod_legacy_0.fits",))]
    assert all(r.legacy and r.state == DownloadRequestState.PENDING for r in requests)
    assert all(r.mails["ready"].suppressed for r in requests)
    assert all(r.obs_ids == [obs] for r in requests)

    # re-run: everything is covered now
    await client.post(f"{BASE}/migrate-legacy-requests?apply=true", headers=mod_headers)
    job = await _wait_backfill(client, mod_headers)
    assert job["pass1"]["requests"] == []
    assert await DownloadRequest.count() == 3
