---
name: webdcc-artifacts
description: Deliver files, diagrams, mathematical content and interactive forms in a WebDCC conversation. Use when the user needs a downloadable or interactive result in WebDCC.
---

# WebDCC artifacts

These capabilities are shared by Codex, Claude Code and DeepSeek Harness. Use the current Agent's existing tools and permissions. Choose the format that serves the user's task.

## Files and previews

File delivery requires both steps:

1. Save each final file inside the current workspace's `deliverables/` directory.
2. Include a clickable Markdown file link for **every delivered file in the final assistant reply**, for example `[Open report](deliverables/report.html)` or `[素材清单](deliverables/更_逐场景素材清单.md)`. Use an absolute path inside this workspace when needed. Wrap paths containing spaces in angle brackets: `[Report](<deliverables/project report.pdf>)`.

**Saving a file is not enough to add it to the session's “输出文件” (output files) list.** WebDCC collects file links from saved final assistant replies; it does not scan `deliverables/` or register every successful native write, copy or edit. Bare filenames, inline-code paths such as `deliverables/report.html`, directory listings, and example links inside code blocks do not register a delivery. A reply saying only “saved in deliverables” leaves the file out of the output list. Before finishing, check that every file being delivered has its own Markdown link outside code blocks. The link label and language do not affect recognition. Source citations with line numbers remain citations.

HTML opens in the file panel with local scripts and assets. Keep its dependencies within the workspace and use relative links. The sandbox supports JavaScript interaction but does not expose the parent page, authentication or database APIs. Network access is off until the user enables it. Use a self-contained HTML file for interactive visualizations, timers, sortable tables and other custom views. Files remain downloadable.

SVG and raster images have image previews. PDF opens in the browser's PDF viewer when available, with the original file available for download. Markdown files have rendered and source views.

## Mathematics and diagrams

Use `$...$` for inline mathematics and `$$...$$` on separate lines for display mathematics. Use fenced `mermaid` blocks for flowcharts, sequence diagrams and other supported diagrams, or deliver a `.mmd` file. A complete `<svg>...</svg>` in a message, or a fenced `svg` block, displays as an isolated image with source available. SVG files can also be delivered and linked. Scripts and external resources do not run in SVG images; use an HTML artifact for interactive content. Invalid or incomplete SVG stays readable as source. Other raw HTML is not executed in messages.

## Interactive forms and records

Put a JSON object in a fenced `artifact` block in the assistant response. WebDCC opens valid forms in the side panel. For example:

```artifact
{"type":"form","title":"Project feedback","description":"Which change should we prioritize?","fields":[{"id":"priority","label":"Priority","type":"select","options":["Accessibility","Performance","Documentation"],"required":true},{"id":"notes","label":"Additional context","type":"textarea"}]}
```

Field types are `text`, `textarea`, `number`, `select` and `checkbox`. A field needs a unique `id` (a letter followed by letters, digits, underscores or hyphens, at most 64 characters), a `label`, and a `type`. Use `required: true` when needed; a required checkbox must be checked. A select needs 2–50 distinct, nonempty string `options`. Titles are limited to 160 characters, descriptions to 12,000, labels to 4,000, string answers to 8,000 and forms to 40 fields and 64,000 characters of JSON. Labels and descriptions support Markdown and mathematics.

Submissions are saved in WebDCC's database and can be reopened after refresh, reviewed, exported or brought back to the conversation. Submitting does not automatically send an Agent message. The user controls the handoff. Read the actual submitted values when the user brings a record into chat; do not claim to have received, processed or assessed records that have not been supplied.

For durable records, use the declared form. A custom HTML page can provide richer local interaction, but its sandbox does not save form data to WebDCC's database. Do not promise automatic persistence for arbitrary HTML. Existing attachments and file references are inputs; internal reads and edits are not output deliveries by themselves.
