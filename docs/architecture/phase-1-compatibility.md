# Phase 1: compatibility and diagnostics

Implementation checkpoint; verification pending. These modules are offline contracts and do not
install, start, or modify Discord.

Topology classification is based on exact host-specific archive digests from an independently
verified catalog. The stock and Vencord layouts target the primary and wrapped archive respectively.
Existing Aerisar and migration layouts require a recognized stock backup. Unknown or ambiguous
layouts fail closed. Logical archive slots are not assumptions about actual filenames.

Recovery decisions distinguish original, replacement and stock backup identity. A journal alone
does not establish authenticity; future filesystem integration must independently validate identity
and path safety under an exclusive lock. The crash-loop policy returns a safe-mode decision and
never restarts the client.

The diagnostics buffer holds bounded scalar process samples, explicitly preserving unavailable
metrics as null. Process generation, role and time constrain comparisons. No collector is installed
in Discord yet.

Outstanding: real archive catalog, native startup contract and delegation, filesystem transaction
adapter and fault injection, installed Electron probes, disposable-host startup and rollback.
