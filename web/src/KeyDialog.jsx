/**
 * 「需要 API Key」弹窗。
 *
 * **为什么单独一个组件、而且是懒加载的**：它里面用了 TextField，
 * 而 TextField 会拉进 mdui 的 text-field / select / menu-item / switch
 * —— 占 mdui 全部体积的 43%（gzip 约 15 KB）。
 *
 * 这个弹窗只有一种情况会出现：服务端配了 API_KEY、而本机浏览器还没存过。
 * 绝大多数使用者永远看不到它，没有理由让它占首屏。
 * 拆成独立 chunk 后，只有真的弹出时才去下载那 15 KB。
 *
 * 代价：第一次弹出来会有一小段加载延迟。可接受 —— 它是个模态框，
 * 用户此刻本来就在等自己输入，不是在看内容。
 */
import { useState } from 'react';

import { getApiKey } from './api.js';
import { Btn } from './ui.jsx';
import { TextField } from './ui-form.jsx';

export default function KeyDialog({ initialValue = '', onSave, onClear, onClose }) {
  const [draft, setDraft] = useState(initialValue);

  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div className="dialog-card" onClick={(event) => event.stopPropagation()}>
        <h2>需要 API Key</h2>
        <p className="muted">
          服务端配置了 <code>API_KEY</code>，后台接口需要带上同一个 key 才能访问。
          输入一次后会保存在本机浏览器的 localStorage 里（key 在项目根目录的 .env，或控制台「设置」页里改）。
        </p>
        <TextField
          label="API Key"
          type="password"
          togglePassword
          value={draft}
          onChange={setDraft}
          autosize
        />
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          {getApiKey() ? (
            <Btn variant="text" onClick={onClear}>
              清除已保存的 Key
            </Btn>
          ) : null}
          <Btn variant="text" onClick={onClose}>
            取消
          </Btn>
          <Btn variant="filled" onClick={() => onSave(draft.trim())}>
            保存并重试
          </Btn>
        </div>
      </div>
    </div>
  );
}
