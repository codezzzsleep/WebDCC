# Claude permission restrictions preview

The workspace permission menu uses `SDK.resolveSettings` in the same isolated
profile environment as existing SDK history reads, loading user/project/local
settings. It returns only whether bypass or auto mode is disabled, and whether
the SDK reports machine policy sources that did not load. Settings bodies, policy
helper configuration, credentials and file contents are not returned to the page.

The resolver is a settings preview, not an authorization engine. It does not run
`policyHelper`; runtime trust filtering, managed session overrides and subsequent
native policy changes remain the CLI's responsibility. An option with no observed
restriction means it may be requested, not that it is currently effective or that
all native policies permit it. Existing requested/effective permission state and
native initialization/status observations remain independent.

The server repeats the workspace restriction read for explicit mode selection
when creating, restoring or changing a session. `inherit` supplies no override and
remains available when the SDK cannot resolve restrictions. A reported incomplete
machine policy disables explicit selections until the source is readable. Failed
reads do not fall back to treating static adapter modes as currently allowed.
Opening the menu refreshes the workspace catalog; native policy can still change
between this preview and the actual query, where the native runtime arbitrates.

This implementation does not edit profile files or managed policy. It was prepared
without tests, builds or native validation under the current contribution split.
