// The fixed question that asks a session to report a Polyforge problem for the feedback dialog, and the one line that
// says it found none. Whitespace is ignored when matching the answer so a missing space or a full stop still counts.
export const reportPrompt = `请只根据这次对话里已有的内容，总结遇到的 Polyforge 本身的问题。Polyforge 是我正在用的这个工具：它的网页、手机和 Mac 应用、主机、会话界面、工作流、工单、pf 命令和自带技能。我会把你的回答填进反馈表，公开发布。

- 第一行用一句话写清是什么问题，不超过 40 个字。从第二行起写当时在做什么、看到了什么、报错原文。有几个问题就分开写，全文不超过 800 字。
- 照实写，只写对话里真的发生过的。不猜原因，不凑数。我自己项目的代码、测试和依赖的问题不算。
- 不写密钥、令牌、主机地址、姓名和邮箱，不写我项目的名字、代码和内容。
- 直接回这段文字，不要开场白。不要调用任何工具或技能，不要查代码，也不要替我提交反馈。
- 没有这样的问题，就只回这一句：没有发现 Polyforge 的问题`;

export const reportNone = '没有发现 Polyforge 的问题';

export function reportSaysNone(text: string): boolean {
  const compact = text.replace(/\s+/g, '');
  return compact.startsWith(reportNone.replace(/\s+/g, ''));
}
