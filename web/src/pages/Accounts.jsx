import { useCallback, useEffect, useState } from 'react';

import { adminApi } from '../api.js';
import {
  Banner,
  Btn,
  Card,
  Chip,
  Empty,
  ErrorBanner,
  IconBtn,
  askConfirm,
  formatMs,
  notify,
  toast,
} from '../ui.jsx';
import { Select, TextField } from '../ui-form.jsx';

const MODE_OPTIONS = [
  { value: 'append', label: '追加到现有号池' },
  { value: 'replace', label: '替换全部（覆盖号池）' },
];

/**
 * 池子跳过的节点类型汇总，例如 `ss×12、vmess×3`。
 *
 * 为什么要显示：Clash 订阅里绝大多数是 ss/vmess，我们只能走 HTTP/SOCKS。
 * 不显示的话，用户看到「拉到 50 个、可用 2 个」只会以为解析坏了。
 */
function skipSummary(skipped) {
  if (!skipped || typeof skipped !== 'object') return '';
  return Object.entries(skipped)
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => `${type}×${count}`)
    .join('、');
}

export default function Accounts({ hasToken, onConfigured }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [input, setInput] = useState('');
  const [mode, setMode] = useState('append');
  const [verifying, setVerifying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [verifyResults, setVerifyResults] = useState(null);
  const [pendingRestart, setPendingRestart] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResults, setProbeResults] = useState(null);
  /** 出口代理：一行一个，与已保存 token 同序；空行 = 直连 */
  const [proxyDraft, setProxyDraft] = useState('');
  const [savingProxy, setSavingProxy] = useState(false);
  const [refreshingPool, setRefreshingPool] = useState(false);

  // 是否处于"首次配置"状态：服务端说没有 token，且本地也确实没存过
  const needsSetup = hasToken === false && !(data?.savedCount > 0);

  const load = useCallback(async () => {
    try {
      const next = await adminApi('/accounts');
      setData(next);
      setProxyDraft((next.proxies ?? []).join('\n'));
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const verify = async () => {
    if (!input.trim()) {
      toast('先粘贴要校验的 token');
      return;
    }
    setVerifying(true);
    setVerifyResults(null);
    try {
      const result = await adminApi('/accounts/verify', { method: 'POST', body: { tokens: input } });
      setVerifyResults(result.results ?? []);
      if (result.ok) toast('全部校验通过');
    } catch (err) {
      await notify(err.message, '校验失败');
    } finally {
      setVerifying(false);
    }
  };

  const save = async () => {
    if (!input.trim()) {
      toast('先粘贴要保存的 token');
      return;
    }
    setSaving(true);
    try {
      const result = await adminApi('/accounts', { method: 'POST', body: { tokens: input, mode } });
      setPendingRestart(Boolean(result.restartRequired));
      setInput('');
      setVerifyResults(null);
      await load();
      toast(`已保存 ${result.savedCount} 个 token`);
      if (result.restartRequired) {
        // 首次配置时把"需要重启"说得更明确：不重启就一直用不了
        await notify(
          needsSetup
            ? 'token 已保存。还差最后一步：重启服务让新号池生效，之后就能正常对话了。'
            : result.message,
          needsSetup ? '配置已保存，需要重启' : '需要重启生效',
        );
      } else {
        onConfigured?.();
      }
    } catch (err) {
      await notify(err.message, '保存失败');
    } finally {
      setSaving(false);
    }
  };

  /**
   * 保存出口代理：一行一个，与「已保存的 token」同序，空行 = 直连。
   *
   * 代理按账号配（不是全局），所以编辑框的每一行都对应上面表格里的第 N 个 token。
   */
  const saveProxy = async () => {
    setSavingProxy(true);
    try {
      const proxies = proxyDraft.split('\n').map((line) => line.trim());
      const result = await adminApi('/accounts/proxies', { method: 'POST', body: { proxies } });
      setPendingRestart(Boolean(result.restartRequired));
      toast(result.message);
      await load();
    } catch (err) {
      await notify(err.message, '保存出口代理失败');
    } finally {
      setSavingProxy(false);
    }
  };

  /** 立即刷新代理池：重新拉列表 + 探活（不影响正在跑的请求） */
  const refreshPool = async () => {
    setRefreshingPool(true);
    try {
      const result = await adminApi('/accounts/proxy-pool/refresh', { method: 'POST' });
      toast(`池子已刷新：可用 ${result.healthy} 个（候选 ${result.candidates}，${result.ms}ms）`);
      await load();
    } catch (err) {
      await notify(err.message, '刷新代理池失败');
    } finally {
      setRefreshingPool(false);
    }
  };

  const remove = async (index) => {
    const ok = await askConfirm(`确定从号池里删除第 ${index} 个 token 吗？`, '删除 token', '删除');
    if (!ok) return;
    try {
      await adminApi('/accounts/remove', { method: 'POST', body: { index } });
      await load();
      setPendingRestart(true);
      toast('已删除，重启后生效');
    } catch (err) {
      await notify(err.message, '删除失败');
    }
  };

  const restart = async () => {
    setRestarting(true);
    try {
      await adminApi('/restart', { method: 'POST' });
      toast('正在重启，等待服务恢复…');
      let recovered = false;
      for (let i = 0; i < 45; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        try {
          const res = await fetch(`/healthz?ts=${Date.now()}`, { cache: 'no-store' });
          if (res.ok) {
            recovered = true;
            break;
          }
        } catch {
          /* 继续等 */
        }
      }
      if (recovered) {
        setPendingRestart(false);
        await load();
        toast('服务已恢复，号池已加载');
        // 首次配置完成：回到概览页，让用户看到"已就绪"的状态
        if (needsSetup) onConfigured?.();
      } else {
        await notify('重启后 45 秒内没有恢复，请到日志页查看原因。', '重启超时');
      }
    } catch (err) {
      await notify(err.message, '重启失败');
    } finally {
      setRestarting(false);
    }
  };

  /**
   * 立即复检运行中的号池。
   *
   * 和上面「校验登录态」的区别：那个校验的是你刚粘进输入框的 token，
   * 这个复检的是**进程里正跑着的账号**，用来验证「自动恢复」有没有生效。
   */
  const probe = async () => {
    setProbing(true);
    setProbeResults(null);
    try {
      const result = await adminApi('/accounts/probe', { method: 'POST' });
      if (!result.probed) {
        toast(result.message || '当前引擎不支持账号复检');
        return;
      }
      setProbeResults(result.results ?? []);
      await load();
      const failed = (result.results ?? []).filter((item) => !item.ok).length;
      toast(result.ok ? `${result.probed} 个账号复检通过` : `${result.probed} 个账号中 ${failed} 个未通过`);
    } catch (err) {
      await notify(err.message, '复检失败');
    } finally {
      setProbing(false);
    }
  };

  const runtime = data?.runtime ?? [];
  const saved = data?.saved ?? [];
  const needsProbe = data?.needsProbe ?? 0;
  const probeIntervalMs = data?.probeIntervalMs ?? 0;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>账号</h1>
          <p className="muted">
            userToken 从浏览器 F12 → Application → Local Storage → chat.deepseek.com → userToken → value 复制。
            一行一个，支持多个（号池会轮询换号绕限流）。
          </p>
        </div>
        <div className="page-actions">
          <Btn variant="tonal" icon="refresh" onClick={load}>
            刷新
          </Btn>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      {needsSetup ? (
        <Card title="第 1 步：获取 userToken" subtitle="还没有配置登录态，完成下面的步骤就能开始用">
          <div className="stack">
            <ol className="setup-steps">
              <li>
                用浏览器打开{' '}
                <a href="https://chat.deepseek.com" target="_blank" rel="noreferrer">
                  chat.deepseek.com
                </a>{' '}
                并登录
              </li>
              <li>
                按 <kbd>F12</kbd> 打开开发者工具，切到 <kbd>Console</kbd> 标签
              </li>
              <li>
                执行下面这行，复制输出的那一串：
                <div className="setup-code">localStorage.getItem(&quot;userToken&quot;)</div>
              </li>
              <li>把复制到的内容粘贴到下面的输入框，点「校验登录态」确认有效，再点「保存」</li>
            </ol>
            <Banner tone="info" icon="info">
              输出的可能是 <code>{'{"value":"...","__version":"0"}'}</code> 这样的 JSON，直接整段粘贴即可，会自动解析出里面的 token。
            </Banner>
          </div>
        </Card>
      ) : null}

      {pendingRestart ? (
        <Banner
          tone="warn"
          icon="restart_alt"
          actions={
            <Btn variant="filled" size="small" loading={restarting} onClick={restart}>
              立即重启
            </Btn>
          }
        >
          token 已写入 data/auth.json，但运行中的进程还在用旧号池。重启服务后生效。
        </Banner>
      ) : null}

      <Card
        title={needsSetup ? '第 2 步：粘贴并保存' : '添加 / 更新 token'}
        subtitle="粘贴后可以先校验登录态，再保存"
      >
        <div className="stack">
          <TextField
            label="userToken（可多行）"
            placeholder={'粘贴 userToken，一行一个\n也支持 localStorage 里的原始值 {"value":"...","__version":"0"}'}
            rows={4}
            value={input}
            onChange={setInput}
            helper="多个 token 用换行、空格或逗号分隔都可以"
          />
          <div className="row">
            <Select value={mode} onChange={setMode} options={MODE_OPTIONS} style={{ width: 220 }} />
            <div className="grow" />
            <Btn variant="outlined" icon="verified_user" loading={verifying} onClick={verify}>
              校验登录态
            </Btn>
            <Btn variant="filled" icon="save" loading={saving} onClick={save}>
              保存
            </Btn>
          </div>

          {verifyResults ? (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Token</th>
                    <th>结果</th>
                    <th>说明</th>
                    <th>耗时</th>
                  </tr>
                </thead>
                <tbody>
                  {verifyResults.map((item, index) => (
                    <tr key={`${item.token}-${index}`}>
                      <td className="mono">{item.token}</td>
                      <td>{item.ok ? <Chip tone="ok">有效</Chip> : <Chip tone="error">失败</Chip>}</td>
                      <td className="muted">{item.detail}</td>
                      <td className="numeric">{item.ms != null ? formatMs(item.ms) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      </Card>

      <Card
        title={`已保存的 token（${data?.savedCount ?? saved.length} 个）`}
        subtitle="data/auth.json · 重启服务后加载进号池"
      >
        {saved.length ? (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Token</th>
                  <th>出口</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {saved.map((item) => (
                  <tr key={item.index}>
                    <td className="numeric">{item.index}</td>
                    <td className="mono">{item.token}</td>
                    <td className="mono">{item.proxy ?? <span className="muted">直连</span>}</td>
                    <td>
                      <IconBtn
                        icon="delete_outline"
                        title="从号池删除"
                        onClick={() => remove(item.index)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>号池是空的，先在上面粘贴 userToken 保存</Empty>
        )}
      </Card>

      <Card
        title="出口代理（每个账号一行）"
        subtitle="一行对应上面表格里的第 N 个 token · 空行表示直连 · 保存后重启生效"
        actions={
          <Btn variant="tonal" icon="vpn_key" loading={savingProxy} onClick={saveProxy}>
            保存出口代理
          </Btn>
        }
      >
        <Banner tone="info" icon="dns">
          几个号共用同一个出口 IP 时，「换号」本身就是最容易被风控串起来的特征。
          给每个号配独立出口是唯一能真正解耦多号的措施。支持
          <code>http / https / socks4 / socks4a / socks5 / socks5h</code>，
          凭据写成 <code>user:pass@host:port</code>；写进
          <code>data/auth.json</code> 的 <code>proxies</code> 字段。
          页面上只回显<b>打码后</b>的地址 —— 带 <code>***</code> 的行表示保持原值不变，
          清空该行才是取消代理。
        </Banner>
        <TextField
          label="每行一个代理（第 1 行 = 第 1 个 token）"
          placeholder={'http://user:pass@10.0.0.1:8080\nhttp://10.0.0.2:8080'}
          rows={Math.max(3, (data?.proxies ?? []).length + 1)}
          value={proxyDraft}
          onChange={setProxyDraft}
          helper={
            (data?.saved ?? []).length
              ? `当前 ${(data?.proxies ?? []).filter(Boolean).length}/${data.saved.length} 个账号配了代理`
              : '号池是空的，先加 token'
          }
        />
      </Card>

      <Card
        title="出口代理池"
        subtitle={
          data?.proxyPool
            ? `可用 ${data.proxyPool.healthy} / 候选 ${data.proxyPool.candidates} · 冷却 ${data.proxyPool.cooling} · 每 ${Math.round((data.proxyPool.refreshMs ?? 0) / 60000)} 分钟自动刷新`
            : '没有配置来源（在「设置」页填 DEEPSEEK_PROXY_POOL_SOURCES）'
        }
        actions={
          data?.proxyPool ? (
            <Btn variant="tonal" icon="refresh" loading={refreshingPool} onClick={refreshPool}>
              立即刷新
            </Btn>
          ) : null
        }
      >
        {data?.proxyPool ? (
          <>
            {data.proxyPool.lastError ? (
              <Banner tone="warn" icon="warning">
                上次刷新有部分来源失败：{data.proxyPool.lastError}
              </Banner>
            ) : null}
            <div className="table-wrap">
              <table className="data">
                <tbody>
                  <tr>
                    <td>可用出口</td>
                    <td className="numeric">{data.proxyPool.healthy}</td>
                  </tr>
                  <tr>
                    <td>上次刷新</td>
                    <td>
                      {data.proxyPool.lastRefreshAt
                        ? new Date(data.proxyPool.lastRefreshAt).toLocaleString('zh-CN', { hour12: false })
                        : '还没刷新过'}
                    </td>
                  </tr>
                  {data.proxyPool.kind ? (
                    <tr>
                      <td>上次拉取的格式</td>
                      <td className="mono">{data.proxyPool.kind}</td>
                    </tr>
                  ) : null}
                  {skipSummary(data.proxyPool.skipped) ? (
                    <tr>
                      <td>跳过的节点</td>
                      <td className="mono">{skipSummary(data.proxyPool.skipped)}</td>
                    </tr>
                  ) : null}
                  <tr>
                    <td>出口列表（打码）</td>
                    <td className="mono">
                      {(data.proxyPool.proxies ?? []).length
                        ? (data.proxyPool.proxies ?? []).join('  ')
                        : '—'}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="muted" style={{ marginTop: 8 }}>
              池子只给「没手工配代理」的账号补空缺；同一个号在池子不变时始终用同一个出口
              （出口 IP 频繁变化本身就是风控特征）。出口挂了会被冷却 5 分钟，并在同一次请求里换号。
            </p>
          </>
        ) : (
          <Empty>
            代理池没启用。在「设置」页把 DEEPSEEK_PROXY_POOL_SOURCES 填成代理列表的 URL 或本地文件路径
            （每行一个），保存后重启服务。
          </Empty>
        )}
      </Card>

      <Card
        title={`运行中的号池（${runtime.length} 个）`}
        subtitle={data?.savedAt ? `上次保存：${new Date(data.savedAt).toLocaleString('zh-CN', { hour12: false })}` : null}
        actions={
          runtime.length ? (
            <Btn variant="tonal" icon="monitor_heart" loading={probing} onClick={probe}>
              立即复检
            </Btn>
          ) : null
        }
      >
        {runtime.length && probeIntervalMs > 0 ? (
          <Banner tone={needsProbe > 0 ? 'warn' : 'info'} icon="autorenew">
            {needsProbe > 0
              ? `有 ${needsProbe} 个账号处于停用 / 冷却状态。后台每 ${Math.round(probeIntervalMs / 60000)} 分钟会自动复检一个，通过就自动恢复；也可以点右上角「立即复检」马上验证。`
              : `后台每 ${Math.round(probeIntervalMs / 60000)} 分钟自动复检停用 / 冷却中的账号，通过就自动恢复，无需重启。`}
          </Banner>
        ) : null}

        {probeResults ? (
          <div className="table-wrap" style={{ marginBottom: 12 }}>
            <table className="data">
              <thead>
                <tr>
                  <th>#</th>
                  <th>复检结果</th>
                  <th>说明</th>
                  <th>耗时</th>
                </tr>
              </thead>
              <tbody>
                {probeResults.map((item) => (
                  <tr key={item.index}>
                    <td className="numeric">{item.index}</td>
                    <td>
                      {item.ok ? <Chip tone="ok">通过</Chip> : <Chip tone="error">失败</Chip>}
                    </td>
                    <td className="muted">{item.detail || '—'}</td>
                    <td className="numeric">{item.ms != null ? formatMs(item.ms) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {runtime.length ? (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Token</th>
                  <th>状态</th>
                  <th>请求数</th>
                  <th>限流次数</th>
                  <th>错误数</th>
                  <th>冷却</th>
                  <th>已自动恢复</th>
                  <th title="后台探活累计失败次数；成功一次清零">探活失败</th>
                  <th>最近错误</th>
                </tr>
              </thead>
              <tbody>
                {runtime.map((account) => (
                  <tr key={account.index}>
                    <td className="numeric">{account.index}</td>
                    <td className="mono">{account.token}</td>
                    <td>
                      {account.probing ? (
                        <Chip tone="info">复检中</Chip>
                      ) : account.authFailed ? (
                        <Chip tone="error" title="后台探活会定时复检；token 真的换了才会恢复">
                          登录态失效
                        </Chip>
                      ) : account.available ? (
                        <Chip tone="ok">可用</Chip>
                      ) : (
                        <Chip tone="warn">冷却 {formatMs(account.cooldownMs)}</Chip>
                      )}
                    </td>
                    <td className="numeric">{account.requests}</td>
                    <td className="numeric">{account.limited}</td>
                    <td className="numeric">{account.errors}</td>
                    <td className="numeric">{account.cooldownMs ? formatMs(account.cooldownMs) : '—'}</td>
                    <td className="numeric">{account.recovered ? `${account.recovered} 次` : '—'}</td>
                    <td className="numeric">{account.probeFailures ? account.probeFailures : '—'}</td>
                    <td className="muted">{account.lastError || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>运行中的进程没有账号：先在「已保存的 token」里添加并重启服务</Empty>
        )}
      </Card>
    </div>
  );
}
