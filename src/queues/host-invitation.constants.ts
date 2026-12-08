export const HOST_INVITATION_QUEUE = 'host-invitation'

/** Evaluate one invitee (payload: { inviteeUserId }). */
export const HOST_INVITATION_EVALUATE_JOB = 'evaluate'
/** Daily safety sweep over every ACTIVE invitation (also rebuilds the pending Redis set). */
export const HOST_INVITATION_SWEEP_JOB = 'sweep'

/**
 * Events for one invitee inside the same window collapse into one evaluation that runs just
 * after the window closes (a lucky-gift combo burst = one evaluation, not hundreds).
 */
export const HOST_INVITATION_DEBOUNCE_MS = 30_000
/** Extra delay after the window closes, so the last event's transaction is surely committed. */
export const HOST_INVITATION_DEBOUNCE_GRACE_MS = 2_000

/** Sweep batch size (keyset pagination over host_invitations). */
export const HOST_INVITATION_SWEEP_BATCH = 200
