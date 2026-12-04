# 2026-08-22: A Scaleway server delete is a full teardown chain

`ScalewayProvider.deleteServer` captures the server's volumes and public IPs,
terminates it (plain DELETE when the state machine refuses), waits until it
is gone, deletes the SBS root volume (`volumes['0']`) through the Block
Storage API, and releases any flexible IPv4 that survived. It runs the whole
chain in both modes; `waitUntilGone` only picks the return value. Any other
attached volume is a CSI volume and is kept for its PVC, as the Pulumi
provider's own delete does; destroy reaps those through the PV capture. This
predates the first public commit (2026-08-22).

**Why:** `terminate` deletes `l_ssd` and `scratch` volumes but only detaches
`sbs_volume` ones (SDK wording), and BASIC3 and COMPUTE3 types cannot use
local SSD, so every root volume is SBS and a bare delete leaks a billed volume
every time. Flexible IPv4s survive server deletion and keep billing. The
volumes can only be deleted after termination completes, so the default
"fire and return" mode of the other providers would trade scale latency for
an unbounded billing leak.

**Do not undo:** do not return before the volume and IP steps, and do not
delete volumes other than the root.
