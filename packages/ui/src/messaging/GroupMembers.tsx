import { useState } from 'react';
import { errorText } from '@polyforge/contract';
import { HostError, outcomeUnknown } from '../kit/host-login.ts';
import { Button, ConfirmDialog, Dialog, ErrorDetail, toast, useClosed } from '../kit/ui/index.ts';
import { groupAt, groupMemberLimit, request, type Contact, type Conversation, type Params } from './team-request.ts';

/** Checkboxes over contacts, in 建群 and when a group gets more members. */
export function ContactChoice({ contacts, chosen, onChange, disabled, legend, empty }: {
  contacts: Contact[]; chosen: string[]; onChange: (chosen: string[]) => void; disabled: boolean; legend: string; empty: string;
}) {
  return <fieldset disabled={disabled}>
    <legend>{legend}</legend>
    {contacts.length ? <ul>{contacts.map(({ id, name }) => <li key={id}><label>
      <input type="checkbox" checked={chosen.includes(id)}
        onChange={event => onChange(event.target.checked ? [...chosen, id] : chosen.filter(other => other !== id))} />
      <span>{name || id}</span></label></li>)}</ul> : <p className="team-messages-note">{empty}</p>}
  </fieldset>;
}

type Parting = { user?: string; name: string };

/** 「成员」 of a group: its creator adds people and takes them out, anyone else may leave. */
export function GroupMembers({ params, group, owner, contacts, bounded, onChanged, onReload, onGone, onClose }: {
  params: Params; group: Conversation; owner?: string; contacts: Contact[];
  /** The AIHub shows newcomers only what is written after they join. */
  bounded: boolean;
  /** The group's new members; `onReload`: the host is to be asked who they are. */
  onChanged: (members: Pick<Conversation, 'members' | 'memberNames'>) => void; onReload: () => void;
  /** The owner is in it no more: it left, or the group is gone (`text` undefined). */
  onGone: (text?: string) => void; onClose: () => void;
}) {
  const closed = useClosed();
  const [chosen, setChosen] = useState<string[]>([]);
  const [parting, setParting] = useState<Parting>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ error: string; detail?: string }>();
  const { id, name, members = [], memberNames = {} } = group;
  const creator = owner !== undefined && group.createdBy === owner;
  const others = contacts.filter(contact => !members.includes(contact.id));
  const called = (user: string) => user === owner ? '你' : memberNames[user] || contacts.find(contact => contact.id === user)?.name || user;

  async function change(run: (signal: AbortSignal) => Promise<void>) {
    setBusy(true);
    setFailure(undefined);
    try { await run(new AbortController().signal); }
    catch (error) {
      if (error instanceof HostError && error.status === 404) return onGone();
      const unknown = outcomeUnknown(error);
      if (unknown) onReload();
      const failed = unknown ? { error: '无法确认成员改了没有，请看名单核对。', detail: errorText(error) } : { error: errorText(error) };
      if (closed.current) toast(`群「${name}」的成员没有改好：${failed.error}`, { tone: 'error' });
      else setFailure(failed);
    } finally { if (!closed.current) { setBusy(false); setParting(undefined); } }
  }
  const add = () => change(async signal => {
    const { conversation } = await request(groupAt(id, params, '/members'), signal, { method: 'POST', body: { members: chosen } }) as { conversation: Conversation };
    setChosen([]);
    onChanged({ members: conversation.members, memberNames: conversation.memberNames });
  });
  const part = ({ user }: Parting) => change(async signal => {
    if (user === undefined) {
      await request(groupAt(id, params, '/leave'), signal, { method: 'POST', body: {} });
      return onGone(`已退出群「${name}」。`);
    }
    await request(groupAt(id, params, `/members/${encodeURIComponent(user)}`), signal, { method: 'DELETE' });
    onChanged({ members: members.filter(member => member !== user), memberNames });
    onReload();
  });

  return <><Dialog title="成员" className="team-messages-dialog" onClose={onClose}
    onSubmit={() => { if (chosen.length && !busy) void add(); }}
    footer={creator ? <Button kind="primary" type="submit" disabled={busy || !chosen.length || members.length + chosen.length > groupMemberLimit + 1}>拉进群</Button>
      : <Button kind="danger" disabled={busy} onClick={() => setParting({ name })}>退出群聊</Button>}>
    <section className="team-messages-members" aria-label="群成员">
      <h3>{name} · {members.length} 人</h3>
      <ul>{members.map(user => <li key={user}><span>{called(user)}</span>
        {user === group.createdBy && <small>创建人</small>}
        {creator && user !== owner && <button type="button" className="shell-button team-messages-link team-messages-danger" disabled={busy} aria-label={`移出 ${called(user)}`}
          onClick={() => setParting({ user, name: called(user) })}>移出</button>}</li>)}</ul>
    </section>
    {creator && <ContactChoice contacts={others} chosen={chosen} onChange={setChosen} disabled={busy} empty="联系人都在群里了"
      legend={`拉人（${chosen.length} 人）`} />}
    {bounded && creator && others.length > 0 && <p className="team-messages-hint">后来的人只看得到加入以后的消息。</p>}
    {failure && <ErrorDetail className="desktop-form-error" detail={failure.detail}>{failure.error}</ErrorDetail>}
  </Dialog>
    {parting && <ConfirmDialog title={parting.user === undefined ? `退出群「${name}」？` : `把 ${parting.name} 移出群「${name}」？`} danger busy={busy}
      message={`${parting.user === undefined ? '退出后看不到这个群' : '移出后对方看不到这个群'}${bounded ? `；再${parting.user === undefined ? '被' : ''}拉进来，只看得到那以后的消息` : ''}。`}
      confirmLabel={parting.user === undefined ? '退出' : '移出'} onConfirm={() => void part(parting)} onCancel={() => setParting(undefined)} />}
  </>;
}
