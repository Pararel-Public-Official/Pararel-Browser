# Pararel API Sample

Minimal extension using the Pararel API (`window.pararel`,
a1.2). See `src/PARAREL_API.md` for the full spec.

It declares read permissions for Teleporter / navigation /
appearance / language / sync / update / shortcuts, plus
`pararelNavigationWrite` so the buttons can switch the
exploration mode to Gravity and back, and
`pararelSummaryRead` / `pararelSummaryWrite` so the summary
buttons can extractively summarize the current page on-device
(with Japanese translations under each sentence), jump to the
first source sentence, and open the summary panel. It also
declares `pararelInheritanceRead` / `pararelSectionTreeRead` /
`pararelSectionSyncRead` and shows the section tree, per-section
sync state and the current tab's inheritance. Creating a
Teleporter
is intentionally **not** permitted (`pararelTeleporterWrite`
is not declared) — the third button shows the permission
denial.

Install it from Pararel's extension screen by choosing this
folder, then open its popup.
