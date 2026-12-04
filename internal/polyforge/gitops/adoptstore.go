package gitops

// adoptstore.go: the credentialed half of adopting an exported capsule
// chain (`pf submit --adopt-capsule`). The runtime imports the exported
// bundle into a daemon-owned local bare repo (the adopt store); once the
// adopted chain reached the hub, PushStoreRefs pushes the store's carrier
// refs — refs/pf-task/* and refs/pf-wip/* — into the work item's hub repo
// with the session credential, so the claim restores the task repos from
// the hub exactly as any re-claim does.

import (
	"context"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

// PushStoreRefs pushes each of refs from the daemon-owned bare repo store
// to o's hub repo under the same name, non-forced: a ref the hub already
// holds at the same commit is a no-op, one it holds elsewhere is refused
// and never overwritten. The store may be shallow (an exported hub repo's
// carriers were pushed shallow); the hub takes the shallow update
// (receive.shallowUpdate). One ref per push, as the carrier and WIP lanes
// push: receive-pack fails to report the status of the second ref of a
// shallow multi-ref push. The first failure ends the call. Nothing
// configured in the store runs (taskrepo hardening, no credential
// helper). Takes the per-WI lock; ctx bounds each push.
func PushStoreRefs(ctx context.Context, o Opts, store string, refs []string) error {
	if len(refs) == 0 {
		return nil
	}
	if o.RemoteURL == "" {
		return &api.Error{Code: api.ErrGitUnauthorized, Detail: "no push remote configured"}
	}
	release := Lock(o.WorkItemID)
	defer release()
	additions, cleanup, err := credentialEnv(o)
	if err != nil {
		return err
	}
	defer cleanup()
	env, err := hubEnv(o, false, additions)
	if err != nil {
		return &api.Error{Code: api.ErrGitInternal, Detail: err.Error()}
	}
	for _, ref := range refs {
		args := append(append(carrierTmpFlags(store), carrierProtocolFlags(o)...),
			"push", "--no-recurse-submodules", o.RemoteURL, ref+":"+ref)
		if out, err := gitTimedCtx(ctx, carrierPushTimeout, env, "", args...); err != nil {
			return &api.Error{Code: api.ErrGitInternal, Detail: strings.TrimSpace(out) + ": " + err.Error()}
		}
	}
	return nil
}
