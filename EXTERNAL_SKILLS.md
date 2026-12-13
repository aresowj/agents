# External Skills Manifest

This file records skills installed outside this repository so the shared Codex skill set can be restored later.

## Installation Details

- Destination: `C:\Users\areso\.agents\skills`
- Installed: 2026-09-02
- Installer: `C:\Users\areso\.codex\skills\.system\skill-installer\scripts\install-skill-from-github.py`
- Restart Codex after restoring skills so they are discovered.

## Pinned Sources

### OpenAI Curated Skills

- Repository: `https://github.com/openai/skills.git`
- Ref: `49f948faa9258a0c61caceaf225e179651397431`
- Skills:
  - `security-best-practices` from `skills/.curated/security-best-practices`
  - `security-threat-model` from `skills/.curated/security-threat-model`

### addyosmani Agent Skills

- Repository: `https://github.com/addyosmani/agent-skills.git`
- Ref: `d2c37ef6225dd8726cdd369a8030307f48592d26`
- Skills:
  - `api-and-interface-design` from `skills/api-and-interface-design`
  - `frontend-ui-engineering` from `skills/frontend-ui-engineering`
  - `observability-and-instrumentation` from `skills/observability-and-instrumentation`
  - `performance-optimization` from `skills/performance-optimization`
  - `test-driven-development` from `skills/test-driven-development`

## Restore Commands

Run these commands from any directory with network access. The destination directory must exist and the listed skill directories must not already exist, because the installer refuses to overwrite an existing skill.

```powershell
$installer = 'C:\Users\areso\.codex\skills\.system\skill-installer\scripts\install-skill-from-github.py'
$destination = 'C:\Users\areso\.agents\skills'

python $installer --repo openai/skills --ref 49f948faa9258a0c61caceaf225e179651397431 --path `
  skills/.curated/security-best-practices `
  skills/.curated/security-threat-model `
  --dest $destination

python $installer --repo addyosmani/agent-skills --ref d2c37ef6225dd8726cdd369a8030307f48592d26 --path `
  skills/api-and-interface-design `
  skills/frontend-ui-engineering `
  skills/observability-and-instrumentation `
  skills/performance-optimization `
  skills/test-driven-development `
  --dest $destination
```

## Verification

Validate each restored skill with the local skill validator:

```powershell
$validator = 'C:\Users\areso\.codex\skills\.system\skill-creator\scripts\quick_validate.py'
Get-ChildItem $destination -Directory | ForEach-Object {
  python $validator $_.FullName
}
```

## Maintenance Rules

- Review external skill changes before updating the pinned ref.
- Preserve the source repository and skill path when updating an entry.
- Re-run validation after every restore or upgrade.
- Do not install an entire external collection globally without reviewing overlap, scripts, permissions, and activation behavior.
