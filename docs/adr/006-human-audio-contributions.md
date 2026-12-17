# ADR-006 — Publisher-curated human audio contributions

Accepted, 2026-12-05. Requested in poetry#14; platform#937.
Amended 2026-12-17 by owner direction in #1062: publish first, report issues afterward.

The platform accepts human performances of specific public works defined by an
app publisher. This is a bounded public-asset publication service, alongside
community generation, and an explicit narrow exception to ADR-004. It is never
a general upload store, a private document store, or user-to-user collaboration.

Only the current app owner or that app's pinned main workflow can register the
catalog. Each entry identifies a work, language and SHA-256 of its exact text.
Changing or removing a work makes old readings inaccessible. Contributors sign
in, name the reader, and explicitly confirm that it is their own performance and
license it under CC BY 4.0. The immutable submission records that attribution and
license. Valid uploads are published immediately without human approval. Each
work retains one current recording: a new valid upload atomically replaces the
previous version. Rejected and withdrawn audio is deleted. Existing clients keep
receiving `status: 'approved'` for available recordings; this legacy field means
published, not human-reviewed. The separate `review: 'unreviewed'` field states
that no human has reviewed a new upload. Existing eligible pending uploads are
activated by migration 0079; expired or source-mismatched uploads stay out.
The owner can reject or withdraw after publication; legacy approval requests for
an already public version are idempotent.
Public audio rechecks publication on every request; responses are not cached.

Uploads are limited to 25 MB, 1 second to 30 minutes, five per user/app/day,
and 20 upload attempts per user/app/hour (including invalid files). Each publisher
catalog contains at most 500 works. Actual WAV, Ogg Opus or MP4 structure and
duration are checked before storage. Integrity is not a quality judgment; no
listening review is required. The existing content-reporting API accepts listener
reports of an exact reading ID, for its source app owner to investigate afterward.
Reports never automatically hide content. Review notes remain private.

Scheduled pruning also reconciles a bounded page of staged audio with no database
reference. It skips objects uploaded within the last hour, rechecks each database
reference before deletion, and persists a cursor to eventually visit every page.
This removes abandoned uploads even if a worker stops between the object write
and the submission transaction.

Account deletion removes the contributor's recordings and attribution; app
deprovision removes its catalog and audio. Withdrawal immediately revokes public
access, although copies people already downloaded may remain. The deployment
source and generated English fallbacks remain independent of this service.
