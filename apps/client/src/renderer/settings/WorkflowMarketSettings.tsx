import { useEffect, useState } from 'react';
import { errorText } from '../../shared/contract.ts';
import { useAfterOutage } from '../after-outage.ts';
import { connectionLost } from '../host-login.ts';
import { readMarketSettings, writeMarketSettings } from '../workflow-client.ts';
import type { MarketSettings } from '../workflow-client.ts';
import { InlineField, InlineSwitch } from './inline.tsx';
import { Section } from './ui.tsx';

/** A market address: http(s) only; anything else is refused before it is saved (the host checks it again). */
const addressProblem = (value: string) => /^https?:\/\/\S+$/.test(value.trim()) ? undefined : '请填写 http:// 或 https:// 开头的地址。';

/**
 * 设置 › AIHub › 工作流市场: the public AIHub whose market the 工作流 page lists beside this host's AIHubs — the product's
 * default until another address is saved, or turned off. This host's setting (every device opening it shares it).
 */
export function WorkflowMarketSettings() {
  const [read, setRead] = useState<{ value?: MarketSettings; error?: string }>({});
  // No answer is the connection bar's to say: the read goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    const controller = new AbortController();
    readMarketSettings(controller.signal).then(value => { if (!controller.signal.aborted) setRead({ value }); }, error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) outage.lost();
      else setRead({ error: errorText(error) });
    });
    return () => controller.abort();
  }, [outage.again]);
  const value = read.value;
  const save = async (url: string | null) => setRead({ value: await writeMarketSettings(url) });
  return <Section title="工作流市场" scope="host" id="workflow-market">
    {read.error ? <p className="pf-settings-error" role="alert">无法读取工作流市场设置：{read.error}</p>
      : !value ? <p role="status">正在读取…</p> : <>
        <InlineSwitch label="列出公开 AIHub 的工作流" description="工作流页的「工作流市场」里多一个来源，可以查看并复制安装。" checked={value.url !== null}
          onChange={on => save(on ? value.defaultUrl : null)} />
        {value.url !== null && <InlineField label="公开 AIHub 地址" mono value={value.url} validate={addressProblem}
          description={value.encrypted === false ? '未加密连接（http）：市场内容可能被中途篡改，安装时请逐项核对内容哈希和脚本。'
            : value.url === value.defaultUrl ? '产品默认地址。' : `产品默认地址是 ${value.defaultUrl}。`}
          onSave={url => save(url.trim())} />}
      </>}
  </Section>;
}
