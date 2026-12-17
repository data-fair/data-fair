# Dataset Draft Mode

## Overview

File-based datasets can enter a **draft state** when a file is uploaded. The draft system enables users to preview and configure data before it goes live. There are two fundamentally different draft situations:

| | Initial draft (`file-new`) | Update draft (`file-updated`) |
|---|---|---|
| Context | Brand new dataset, never published | Existing dataset, new file uploaded |
| Published version | Does not exist | Still live, serving data |
| Cancel draft | Not possible (delete dataset instead) | Reverts to published version |

## Draft Lifecycle

```mermaid
flowchart TD
    Upload[File Upload] --> HasPublished{Dataset already\npublished?}

    HasPublished -->|No| NewDraft["Initial Draft\n(file-new)"]
    HasPublished -->|Yes| UpdateDraft["Update Draft\n(file-updated)"]

    NewDraft --> SampleIndex["Index 100-line sample\nin draft ES index"]
    UpdateDraft --> SampleIndex

    SampleIndex --> Review["User reviews sample\n+ configures schema/metadata"]

    Review --> Validate["POST /datasets/{id}/draft\n(validate)"]
    Review --> Cancel["DELETE /datasets/{id}/draft\n(cancel)"]
    Review --> ReUpload["Upload new file\n(replace draft)"]

    ReUpload --> SampleIndex

    Validate --> MergePublish["Merge draft → published\nSwap ES index aliases\nRemove draft directory"]
    MergePublish --> Live[Dataset is live]

    Cancel --> Discard["Remove draft files\nDelete draft ES index\nUnset dataset.draft\nClear task progress"]
    Discard --> Reverted["Reverted to published version"]

    style NewDraft fill:#e3f2fd
    style UpdateDraft fill:#fff3e0
    style Live fill:#e8f5e9
    style Reverted fill:#fce4ec
```

## Data Model

When a dataset has a draft, `dataset.draft` contains a copy of draft-specific properties (file, schema, count, etc.). The main dataset properties hold the published version (if any).

```mermaid
classDiagram
    class Dataset {
        +string id
        +string title
        +object file
        +array schema
        +string status
        +date finalizedAt
        +object draftReason
        +object draft
    }

    class DraftReason {
        +string key
        +string message
        +string validationMode
    }

    class DraftObject {
        +object file
        +array schema
        +number count
        +date finalizedAt
        +object bbox
    }

    Dataset --> DraftReason : draftReason
    Dataset --> DraftObject : draft
```

- `draftReason.key`: `'file-new'` or `'file-updated'`
- `draft.*`: mirrors the main dataset fields but for the draft version
- `finalizedAt` on the main dataset: only set if a published version exists

## API Behavior

### The `?draft=true` parameter

When requesting a dataset with `?draft=true`, the API merges draft state into the response:

```
GET /api/v1/datasets/{id}           → published view (draft fields in dataset.draft)
GET /api/v1/datasets/{id}?draft=true → merged draft view (draft overrides main fields)
```

Both views include `draftReason` when a draft exists, so the UI can always detect draft state.

### Draft-aware PATCH

When `dataset.draftReason` is set, all PATCH operations automatically prefix keys with `draft.`:

```
PATCH /api/v1/datasets/{id}  { title: "New Title" }
  → MongoDB update: { "draft.title": "New Title" }
```

Metadata editing works transparently in draft mode — saves target the draft without affecting the published version.

### Elasticsearch Indexing

Only the first **100 lines** of the draft file are indexed (sample for preview). Draft and published data use separate ES indices:

```
Published: {prefix}-{datasetId}
Draft:     {prefix}_draft-{datasetId}
```

On validation, the draft index is promoted to main via alias swap.

These are alias names: the physical indices behind both are named `{prefix}-{datasetId}-{sha1 hash}-{timestamp}`, one prefix for the dataset whatever the alias. Each alias swap deletes the dataset's indices referenced by no alias, but such a delete can fail (e.g. while an ES snapshot holds the index) and an indexing that dies before its swap leaves its new index behind. The hourly sweep `api/src/datasets/es/orphan-indices-worker.ts` (`orphanIndicesCron`) deletes the indices referenced by no alias or belonging to a deleted dataset, once they are 24h old and the dataset is not locked; the delay must stay above the longest indexing, whose new index has no alias until its swap. When the indices of datasets missing from the database are more than 10 and more than 10% of the dataset indices, the sweep refuses to delete them and logs `es-orphan-indices-refused`: data-fair is then probably connected to a wrong or empty database. The aliases are read with `cat.aliases`, not `indices.getAlias` on the wildcard, which can answer 404 when an index of the pattern is deleted during the request on a cluster with constant churn.

One definition of an orphan serves the sweep, the admin page `/admin/elasticsearch` and the per-dataset `_diagnose`: `classifyIndex` / `classifyDatasetIndices` in `api/src/datasets/es/operations.ts`. Every index named after a dataset is `ok`, `orphan` (reason `no-alias` or `dataset-deleted`, deleted by the next sweep) or `pending` (an orphan inside the grace period, with the time left, or of a locked dataset, kept until its task ends). The admin page counts the orphan and pending indices by reason with their store size (replicas included), lists the largest ones, and shows the outcome of the last sweep: its deletions, the refusal of the guard, the deletions that failed (a document `last` of the mongo collection `es-orphan-indices-sweep`, written at each run). `_diagnose` gives the state of each index of the dataset in its `OrphanIndices` warning, with the real delay before the sweep. The draft validation moves the index from the draft alias to the production alias in one atomic update, so a validated index is never left without alias. Every alias switch (`switchAlias`) reads the current targets of the alias with `cat.aliases` too, for the same reason: a `getAlias` answering 404 would make the update add the new index without removing the old one. It then reads them again and removes the alias from any index left next to the new one: an alias on two indices returns the lines of both, and the sweep never sees it. The deletion of the old indices after a switch (`clearAliases`) is best effort and never fails the task, what it leaves is the sweep's: it used to throw on an unexpected alias state, after the draft alias was already gone, and every retry of the validation then failed on the missing draft index (`index_not_found_exception` on `…_draft-<id>`) until the draft was cancelled.

## UI Behavior

### Section Visibility

```mermaid
block-beta
    columns 4
    block:header:4
        columns 4
        h1["Section"] h2["Normal"] h3["file-new"] h4["file-updated"]
    end
    block:data:4
        columns 4
        d1["Data (table, map)"] d2["✅"] d3["✅ 100-line sample"] d4["✅ 100-line sample"]
    end
    block:schema:4
        columns 4
        s1["Schema"] s2["✅"] s3["✅ configure before publish"] s4["✅ compare with published"]
    end
    block:meta:4
        columns 4
        m1["Metadata"] m2["✅"] m3["✅"] m4["✅ edits target draft"]
    end
    block:share:4
        columns 4
        sh1["Share / Permissions"] sh2["✅"] sh3["❌ nothing published"] sh4["✅ published still live"]
    end
    block:apps:4
        columns 4
        a1["Applications"] a2["✅"] a3["❌ nothing published"] a4["✅ apps use published"]
    end
    block:activity:4
        columns 4
        ac1["Activity"] ac2["✅"] ac3["✅"] ac4["✅"]
    end
```

| Section | Normal | file-new | file-updated |
|---------|--------|----------|--------------|
| Data (table, map) | visible | visible (100-line sample) | visible (100-line sample) |
| Schema | visible | visible (configure before publish) | visible (compare with published) |
| Metadata | visible | visible | visible (edits target draft) |
| Share / Permissions | visible | **hidden** (nothing published) | visible (published still live) |
| Applications | visible | **hidden** (nothing published) | visible (apps use published) |
| Activity | visible | visible | visible |

### Available Actions

| Action | Normal | file-new | file-updated |
|--------|--------|----------|--------------|
| Validate draft | — | publish for first time | replace published version |
| Cancel draft | — | **not available** | discard new file |
| Delete dataset | available | available | available |
| Edit metadata | available | available | available (targets draft) |
| Upload new file | available | replace draft file | replace draft file |

### Dataset Store

The dataset store (`ui/src/composables/dataset-store.ts`) accepts a `draft` parameter that cascades to all API calls. When in draft mode and the draft reason is `file-updated`, the store should also fetch the published version (without `?draft=true`) to enable schema/data comparison.

## Key File References

### Backend
| File | Lines | Purpose |
|------|-------|---------|
| `api/src/datasets/service.js` | 161-174 | Draft merge logic in getDataset |
| `api/src/datasets/service.js` | 484-490 | Draft-aware PATCH logic |
| `api/src/datasets/service.js` | 542-626 | validateDraft (publish) |
| `api/src/datasets/service.js` | 628-630 | cancelDraft |
| `api/src/datasets/router.js` | 557-597 | Draft endpoints |
| `api/src/datasets/middlewares.js` | 74-92 | readDataset middleware |
| `api/src/datasets/es/commons.js` | 94-98 | ES alias for draft index |
| `api/types/dataset/schema.js` | 857-895 | Draft schema definition |

### Frontend
| File | Purpose |
|------|---------|
| `ui/src/pages/dataset/[id]/index.vue` | Main page with sections logic |
| `ui/src/pages/dataset/[id]/edit-metadata.vue` | Metadata editor (works in draft) |
| `ui/src/pages/dataset/[id]/table.vue` | Table page (works in draft) |
| `ui/src/components/dataset/dataset-status.vue` | Draft banner + validate/cancel |
| `ui/src/components/dataset/dataset-actions.vue` | Right panel actions |
| `ui/src/composables/dataset-store.ts` | Store with draft param |
| `ui/src/composables/dataset-lines.ts` | Lines query with draft flag |
