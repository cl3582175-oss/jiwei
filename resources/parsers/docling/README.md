# Local parser component admission

This directory freezes a **development candidate**, not a supported product parser.
`dependency-manifest.json` deliberately registers no production capabilities. It
separates package installation, model resources, platform isolation and format
quality. Do not infer support from an upstream format list or conversion success.

## Reproduce on macOS arm64

Use uv 0.12.4 and CPython 3.12.13. Installation is an explicit resource-preparation
operation. Never invoke it from source processing. Only public PyPI wheels are
fetched; hashes in the lock are mandatory and source builds are disabled.

```sh
python3 resources/parsers/docling/bootstrap.py --destination .superpowers/m0/runtime
.superpowers/m0/runtime/bin/python -m unittest discover -s resources/parsers/docling/tests -v
.superpowers/m0/runtime/bin/python resources/parsers/docling/tests/run_admission.py
```

`--offline` requires an already populated uv cache, including the interpreter.
The bootstrap refuses an existing destination and does not modify a running
runtime. A failed installation leaves the destination for inspection; no automatic
retry, fallback download, or runtime activation occurs. Production packaging must
supply its own verified interpreter and signing/notarization path; the developer's
uv-managed interpreter is not a distributable runtime commitment.

`requirements.in` pins direct packages. The hash lock pins 103 distributions.
`installed-distributions.json` records installed license metadata and hashes of
license/notice files. This inventory is not a completed transitive license audit.
Independent publisher signatures/attestations have not been validated.

## Offline resource gate

`verify_resources.py` verifies an explicitly admitted pipeline's nonempty resource
inventory, bundle-relative paths and SHA-256 bytes. Missing, changed, unadmitted,
traversal or escaping-symlink resources fail with `resource_missing`. It has no
network code. The product launcher still needs to call this gate and hold an
immutable, read-only bundle for the whole worker lifetime; checking paths alone
does not prevent replacement between verification and use.

The PDF layout/table/OCR and reranker entries remain unadmitted. Candidate model
revisions and large-file hashes are recorded separately from actual installation
or quality approval. Do not change status based on metadata alone. No PDF/OCR
pipeline may lazily download models. Model loaders must set `trust_remote_code=false`,
use fixed revision/hash artifacts and avoid repository scripts or unreviewed pickle
weights. Prefer safetensors/ONNX; mirror metadata is not executable-code approval. `HF_HUB_OFFLINE=1`,
`TRANSFORMERS_OFFLINE=1`, explicit `artifacts_path`, remote services disabled and
external plugins disabled are necessary configuration, not substitutes for OS
isolation. Layout-heron weights and configuration were downloaded at a fixed commit and
hash-verified; a CPU PDF pipeline smoke ran under the sandbox with OCR and table
structure disabled. This is not full PDF/OCR support. The tested non-model formats
are Markdown, DOCX and PPTX; DOCX did not
provide `prov` for text items and requires native OOXML anchor mapping.

## Platform isolation

`macos-worker.sb` is a candidate profile tested on the host recorded in the
manifest. The executable, Python base, read-only staged input, and writable
scratch directories must be resolved by the trusted launcher. The working
directory must be scratch. The literal `/` read allows dyld startup; it does not
allow recursive reads. User directories are not broadly readable. Metadata and
system runtime files remain readable, and process/Mach permissions require
review when wiring the production launcher. The development test permits the
uv interpreter parent because uv uses an intermediate interpreter symlink; a
packaged launcher should use its single immutable runtime directory.

The probe verifies outbound IP and loopback denial, ungranted content denial,
input write denial, scratch write success, three real grammar parsers, and
Docling Markdown conversion in the same sandbox. It uses only synthetic input.
Windows, Linux and Intel macOS have no validated profile here. Passing on this
host does not establish other OS releases, hostile-input security, signed
installation, IPC limits/cancellation, semantic quality or product E2E behavior.

## Controlled document producer (T027 local host candidate)

`document-parse` is an internal main-process job. Its owner selects the fixed
`document-v1` recipe, captures a real parser input guard and execution lease, and
requires local semantic processing plus persistent-storage authorization. The
registered job returns only status, hashes, identities and counts. Transient
SourceIR, semantic units and artifacts are for T035's separately guarded consumer;
this producer does not activate representations or write indexes.

The reviewed host profiles separately pin CPython/Docling and the existing Electron
RunAsNode entry. PDF/images use Docling; MD/HTML/EPUB/DOC use the existing structural
owners in the controlled Node entry; DOCX/PPTX retain both original OOXML and Docling
evidence. The recipe hash binds both components. Model-inferred PDF/image links
remain `model/suggested`; matching text across Office engines never creates a
verified native location. Unknown/uninterpreted ranges remain visible, and complete
content coverage is not inferred from successful conversion.

Preparation is explicit and never called by a source-processing job:

- `prepare_bundle.py` copies the exact inventory from a verified same-build CPython
  archive, the selected locked site-packages and models, and supplemental notices.
  It does not execute, download or repair any selected runtime. The inventory is a
  separately supplied artifact whose bytes must match `host-profile.json`.
- `prepare_native_bundle.mjs` copies the current build's fixed `documentNative`
  entry/shared chunks, its lockfile-bound existing npm closure and supplied Electron
  application. It adds a fixed CommonJS package boundary so Node never needs a
  parent workspace package config. All bundle files and internal symlinks are
  inventoried. Copying does not attest signing/notarization.
- `DocumentRuntimeStore.installPrepared` verifies an app-pinned content address and
  refuses replacement or deletion during a lease. Both engines share one owner and
  concurrency slot. Per-use verification is asynchronous; process lifetime,
  cancellation and child reaping precede lease release.

The deny-default host sandbox permits only the selected executable, prepared
bundle, staged authorized source and bounded scratch, plus required OS runtime
files. Each actual launch must prove denial of input/runtime/dependency writes,
ungranted reads, outbound connections and loopback before conversion. No source
processing path installs a missing component, selects arbitrary commands or
provides renderer/MCP dispatch. Host configuration is explicit and separate.

`notices/provenance.json` distinguishes verified-archive texts from supplemental
source notices. The archive's missing zlib-ng notice is supplemented with its
release-recipe-linked upstream text; metadata reports system zlib linkage, which
is not proof of an embedded zlib-ng binary. Package SBOMs and original notices are
retained; this is not legal, publisher-attestation or distribution approval.
Windows/Linux, signed installations, product ingestion/activation, real document
quality acceptance and human review remain separate gates.

## Current local admission record alignment (2026-11-16)

The 103-distribution lock and `installed-distributions.json` preserve the initial
bootstrap record. Later local preparation added the separately hash-locked
ONNX Runtime 1.31.0, flatbuffers 25.12.19 and protobuf 7.36.2 to that base. The
reviewed local component identities are the inventories selected by
`host-profile.json` and `native-host-profile.json`. This alignment records the
existing preparation and installer/worker evidence; it is not a new installation,
model run or quality result, and it does not rewrite the initial inventory.

In `notices/provenance.json`, `sha256` remains the upstream byte identity.
`storedSha256`, when present, identifies a reformatted repository metadata file;
the recorded transformation must reproduce the upstream hash without changing
its JSON values. Preparation must still supply the bytes required by the frozen
component inventory. A stored metadata hash never overrides that inventory or
establishes a publisher signature.

Current component installation is restricted to the reviewed local host profile.
The production installer rejects packaged builds and unsupported hosts before
opening the picker. Other OS ports, publisher attestation, signed distribution
and installation/update release acceptance require their own evidence and
authorization. Format/model quality and human acceptance remain separate from
this local component admission record.
