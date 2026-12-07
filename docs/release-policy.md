# Release channels

No channel has a published release. `AERISAR_CHANNEL` selects the manifest channel at packaging
time (`dev` by default).

| Channel   | Requirement before publishing                                                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `nightly` | `pnpm run check` and CI green on the exact commit                                                                                                |
| `beta`    | Nightly requirements, plus maintainer live-client tests: startup, voice, streaming, video, notifications, QuestUI/OrionQuests, update, uninstall |
| `stable`  | Beta requirements over at least one host update, with no open startup or data-loss defect                                                        |

Every release needs explicit maintainer approval, signed commits, `app.asar`, `manifest.json`,
`SHA256SUMS.txt`, and the license and notice files. Adding a host version to
`supportedDiscordHosts` requires testing that version.

Packaging is deterministic for one commit and toolchain: two consecutive local builds produced
identical SHA-256 digests. Cross-machine reproducibility has not been compared.
