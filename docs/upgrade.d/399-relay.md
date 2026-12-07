
## v0.3.0, a Claude sub-agent running in the foreground takes a 转话 too (polyforge#399, rc.2)

A Claude sub-agent's detail panel relays text through the main session
(SendMessage), and Claude takes a SendMessage to a sub-agent only from
the background. A foreground one still running could not take it until
it ended. Now, as in pi-web, sending first asks the host to move it to
the background — Claude's own `background_tasks` request naming the
`Agent` call, the TUI's Ctrl+B: the call returns at once, the main
agent no longer waits for its result (the send button's hint says so),
and the sub-agent runs on and reports as a background one — and then
relays the text. The move goes only once the main session could send;
when the host or Claude does not move it, or the relay does not go
after the move, the text stays in 「已发送的插话」 with the reason in red,
to retry or edit.

New host route: `POST /api/sessions/<id>/background/<agentId>/detach`
(Claude sessions; host login only, so a step agent cannot reach it).

Nothing to do on upgrade. Rolling back to rc.1: the rc.1 host has no
such route and answers 404, which this page shows as
「此主机版本不能转话前台运行的子 Agent，请先升级主机。」 with nothing relayed;
nothing stored changed.
