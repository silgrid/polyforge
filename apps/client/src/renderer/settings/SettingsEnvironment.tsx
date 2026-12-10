import { useState } from 'react';
import { copyText } from '../clipboard.ts';
import { SettingsContainers } from './SettingsContainers.tsx';
import { SettingsSystemPackages } from './SettingsSystemPackages.tsx';
import { Button, Empty, LearnMore, PageHead, Section } from './ui.tsx';
import './settings-environment.css';

/**
 * What an AI agent is told when the owner asks it to install a developer tool on the host. The host installs no
 * language toolchain itself: HOME is on the state volume, so only ~/.local survives a rebuilt container, and
 * ~/.local/bin leads the PATH of terminals, session agents and steps. nvm refuses to run while ~/.npmrc sets `prefix`.
 */
export const devToolsPrompt = [
  '请在这台 Polyforge 主机上安装我需要的开发工具（例如 Go、Node.js 的其他版本、Rust、Java、Python 工具），按下面的规则：',
  '1. 装到 ~/.local 下（例如 ~/.local/go、~/.local/jdk-21），可执行文件放进或链接到 ~/.local/bin。HOME 在主机的状态卷上，容器重建（升级镜像、重装）后只有 HOME 里的东西还在；~/.local/bin 在终端、会话和工单步骤的 PATH 最前面。',
  '2. 优先用官方发布的二进制包（go.dev、nodejs.org、rustup、Adoptium 等），下载后核对官方给的 sha256；也可以用 nvm、rustup、uv 这类装在 HOME 里的版本管理工具。',
  '3. 不要用 apt 装语言工具链（golang、nodejs、openjdk 等）：Ubuntu 软件源里的版本旧，而且装在 /usr 下，容器重建后就没了。',
  '4. 不要在 ~/.npmrc 里写 prefix（也不要 npm config set prefix）：nvm 会因此拒绝工作。',
  '5. 不要用 sudo，也不要改 /etc 和 /usr/local。',
  '6. 装完后在新开的终端里运行 `<工具> --version` 确认，并告诉我装了什么、装在哪里。',
].join('\n');

/**
 * 设置 › 主机 › 开发环境: the developer tools are the owner's own (installed into ~/.local by hand or by an AI agent, with
 * the prompt above to copy, section `dev-tools`); then system packages (SettingsSystemPackages.tsx, its 下载源 too) and
 * the container engine (SettingsContainers.tsx), each on its own route.
 */
export function SettingsEnvironment({ connected }: { connected: boolean }) {
  const [copied, setCopied] = useState<boolean>();
  return <section className="pf-settings-env" aria-label="开发环境">
    <PageHead title="开发环境" description="开发工具由你装到 ~/.local，系统软件包与容器引擎由主机管理；换镜像后都还在。" />
    {!connected && <Empty>未连接主机</Empty>}
    <Section title="开发工具" scope="host" id="dev-tools">
      <p className="pf-settings-help">Go、Node.js 的其他版本、Rust、Java 等由你自己或让 AI 装到 ~/.local；主机不替你装语言工具链。把下面这段提示复制给 AI 即可。</p>
      <pre className="pf-settings-env-prompt" aria-label="装开发工具的提示">{devToolsPrompt}</pre>
      <div className="pf-settings-actions">
        <Button size="small" onClick={() => copyText(devToolsPrompt).then(() => setCopied(true), () => setCopied(false))}>
          复制提示</Button>
        <span className="pf-settings-muted" aria-live="polite">{copied === undefined ? '' : copied ? '已复制' : '无法复制，请手动选择文字。'}</span>
      </div>
      <LearnMore>~/.local/bin 排在终端、会话和工单步骤的 PATH 最前面，同名的工具以这里的为准。仓库要求的主机工具写在仓库的
        .polyforge/verify-scope.conf（host_requires），健康检查逐项核对并给出安装提示。</LearnMore>
    </Section>
    <SettingsSystemPackages connected={connected} />
    <SettingsContainers connected={connected} />
  </section>;
}
