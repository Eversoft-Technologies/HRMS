# F2F interview video recovery

## Problem and resulting behavior

The existing application saved interview text first, then uploaded a single video
request. A failed upload left a text-only interview with no retry or durable browser
copy. The final blob was also always labelled WebM, including when a browser chose MP4.

The recorder now writes each non-empty chunk to IndexedDB while the interview runs.
At submission it persists the final transcript and metadata, then creates the server
record with a random `clientUploadId`. The database enforces uniqueness of that UUID:
repeating a submission after a lost response returns the same recording ID and does
not overwrite its transcript, create another recording, or complete another interview link.

Video uploads retry transient errors up to three total attempts with exponential
backoff. Permanent HTTP errors, including 413, need user action instead of repeated
automatic requests. Pending finalized recordings retry when the browser comes back
online or the site is reopened. A visible recovery panel provides Retry upload,
Download video, and confirmed Discard local copy actions. A successful response must
confirm `videoStatus: ready` and the exact byte count before local chunks are removed.

Interrupted recordings are offered as partial downloads. They are **not** automatically
submitted as completed interviews. Storage failures warn the candidate to keep the
original page open; the complete in-memory video can still upload. A recovered job
known to have lost chunks is blocked from silently uploading a truncated recording.

The upload uses the browser's recording MIME type. The existing server video
processor stores the file under MEDIA_ROOT and creates an indexed MP4 when
possible. The server completes the interview once the video is stored.

## Status meanings

| Status | Where | Meaning |
| --- | --- | --- |
| Recording | Browser | Capture in progress; chunks are being retained locally. |
| Pending | API/browser | Text is saved or awaiting submission; video has not been confirmed. |
| Uploading | Browser | Video request is in progress. Interview completion remains separate. |
| Ready | API/browser | Server stored the video; browser verifies the byte count before cleanup. |
| Failed | API/browser | Retry or investigation is needed. A network failure may leave the API pending because the request never reached it. |
| Interrupted | Browser | Unfinished interview with partial local video; download only. |

The dashboard shows Play, Video pending or Video unavailable, refreshes every 30
seconds, and refreshes immediately after an upload succeeds in the same tab.
Non-empty video data is checked consistently in list and detail responses.
Existing records with stored video are classified ready by the migration; existing
text-only records are classified failed with `No video stored for this interview.`
This classification does not verify whether an existing media file is playable.

## Files changed for this implementation

| File | Change |
| --- | --- |
| `api/models.py` | Store the client upload UUID, original byte count and video status. |
| `api/serializers.py` | Accept the write-only UUID and return status and errors with recording metadata. |
| `api/views.py` | Reuse the same recording on retry, validate uploads and acknowledge the stored byte count. |
| `api/migrations/0128_interview_video_recovery.py` | Add fields and classify existing rows using their stored video flags. |
| `dist/dist/assets/hrms-recording-recovery.js` | Persist chunks and retry uploads from the browser. |
| `dist/dist/assets/index-DCh6bk0Rv4.js` | Connect the recorder, submission and recordings panel to the recovery module. |
| `dist/dist/index.html` | Load the recovery module before the application. |
| `tests/test_recording_recovery.py` | Backend recovery regression tests. |
| `tests/test_recording_recovery.js` | Browser-module recovery tests. |

The repository ships a pre-built React bundle and has no matching interview React
source file. The integration therefore follows the repository's existing pattern:
keep the feature in a readable `hrms-*.js` module and add minimal bundle hooks.
A future replacement/rebuild of that bundle must retain these integration calls.

## Validation

```sh
python manage.py test tests.test_recording_recovery tests.test_recording_video --settings=hrms_project.test_settings
node tests/test_recording_recovery.js
node --check dist/dist/assets/hrms-recording-recovery.js
node --input-type=module --check < dist/dist/assets/index-DCh6bk0Rv4.js
python manage.py makemigrations api --check --dry-run --settings=hrms_project.test_settings
```

## Deployment and browser verification

1. Deploy the backend and recording migration together.
2. Run `python manage.py migrate` against the configured MySQL database before
   serving the new application code.
3. Publish the updated assets/index and run the deployment's usual static collection
   and application restart. Keep the HTML cache-version update.
4. Complete a short camera interview and verify the server reports ready and the
   dashboard video plays, seeks and downloads with the appropriate extension.
5. Disconnect the network during submission. Verify text/video remain in the recovery
   panel, then reconnect or reload. Confirm there is one recording ID and playable video.
6. Close/reload during capture. Verify partial download is available and the interview
   has not been submitted as completed. Also check rejected camera permission and a
   browser that chooses MP4.

## Limits and follow-up

- Browser copies are retained for up to 24 hours and purged on the next visit after
  that age. Recovery needs the same browser profile and site origin; clearing site
  data/private mode/storage eviction can remove it. No video is stored in localStorage.
- Existing videos that were never uploaded cannot be reconstructed from transcripts.
  Recovery requires a browser copy or backup.
- The server receives one binary request per video. Proxy body limits and
  application timeouts must accommodate the expected recording size. When disk
  storage fails, the existing database fallback also depends on MySQL's
  `max_allowed_packet`.
