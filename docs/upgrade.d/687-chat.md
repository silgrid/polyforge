## v0.3.0, 群聊的新成员只看得到加入以后的消息，创建的人能移人 (polyforge#687)

**有什么变化。**

- 后来加进群的人只看得到加入以后的消息，未读数也只算这些；以前能翻到全部历史。退出或被移出后再加回来，从加回来那一刻重新算。
- 创建群的人能把别人移出群：`DELETE /api/v1/conversations/{id}/members/{user}`。被移出的人不能再看、不能再发，他写过的消息留在群里。`pf` 里没有入口，页面上的见 polyforge#688。
- `POST /api/v1/messages` 多收一个 `ai_drafted`，标明这条消息是 AI 起草的，读消息时原样带回。
- 项目里只有一个人时，不能再单独建 `agents:<项目>` 群：建群至少要有另一个成员。

**升级要做的事。** 只有这样的 AIHub 要多做一步：上面有群，而且有 v0.2.x 的主机连过、报过「已送到」（`POST /messages/delivered`）。没有群，或只连过 v0.3.0 及以后的主机，不用做。

新成员看得到的范围，从 `conversation_members.delivered_seq` 记的加入位置算起。旧主机报「已送到」时会把它往后推，升级后这些成员会暂时看不到加入以后、被推到的位置之前的消息；消息没有丢，把它归位就能看到。

什么时候跑：AIHub 升到这个版本并启动以后。新版不再收「已送到」，归位后不会再被推走；升级前跑，旧主机还可能再推一次。先备份，再在 AIHub 数据目录的 `aihub.db` 上查有几行要归位：

```sql
SELECT COUNT(*) FROM conversation_members
WHERE conversation_id IN (SELECT id FROM conversations WHERE kind='group')
  AND delivered_seq <> (SELECT COALESCE(MAX(m.seq),0) FROM messages m
    WHERE m.conversation_id = conversation_members.conversation_id AND m.created_at < conversation_members.joined_at);
```

是 0 就不用做。不是 0，跑下面这句，再查一次应该是 0。它只改群成员的这一列，不动单聊、消息和已读进度，重复跑结果一样：

```sql
UPDATE conversation_members SET delivered_seq = (SELECT COALESCE(MAX(m.seq),0) FROM messages m
  WHERE m.conversation_id = conversation_members.conversation_id AND m.created_at < conversation_members.joined_at)
WHERE conversation_id IN (SELECT id FROM conversations WHERE kind='group');
```
