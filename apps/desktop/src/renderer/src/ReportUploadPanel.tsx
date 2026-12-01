import { useState } from 'react';
import { FileText, Sparkles, Upload } from 'lucide-react';
import type { DashboardSnapshot } from '@contracts';

export function ReportUploadPanel({
  persons,
  personId,
  aiConnected = true,
  aiServiceLabel = 'AI 服务',
  onSelectPerson,
  onImport,
  onDropFiles,
  onConnectAi
}: {
  persons: DashboardSnapshot['persons'];
  personId: string;
  aiConnected?: boolean;
  aiServiceLabel?: string;
  onSelectPerson(personId: string): void;
  onImport(personId: string | null): void;
  onDropFiles(files: File[], personId: string | null): void;
  onConnectAi?: () => void;
}) {
  const [dragActive, setDragActive] = useState(false);
  const person = persons.find((item) => item.id === personId);
  return <section className={`panel report-upload-panel drop-zone${dragActive ? ' is-dragging' : ''}`}
    aria-label="上传报告"
    onDragEnter={(event) => { event.preventDefault(); setDragActive(true); }}
    onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }}
    onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragActive(false); }}
    onDrop={(event) => {
      event.preventDefault();
      setDragActive(false);
      const files = Array.from(event.dataTransfer.files);
      if (files.length) onDropFiles(files, person?.id ?? null);
    }}>
    <div className="report-upload-panel__recipient">
      <div className="report-upload-panel__identity" aria-live="polite">
        <span className="avatar avatar--large" aria-hidden="true">{person?.displayName.slice(0, 1) ?? <FileText size={24} />}</span>
        <div><span className="report-upload-panel__label">本次上传给</span>
          <strong>{person?.displayName ?? '仅保存原件'}</strong>
          <span className="report-upload-panel__relation">{person?.relation ?? '暂不归属成员，不发送给 AI'}</span></div>
      </div>
      <label className="report-upload-panel__select">上传到哪位成员
        <select aria-label="归属成员" value={person?.id ?? ''} onChange={(event) => onSelectPerson(event.target.value)}>
          <option value="">仅保存原件</option>
          {persons.map((item) => <option key={item.id} value={item.id}>{item.displayName} · {item.relation}</option>)}
        </select>
      </label>
    </div>
    <p className="report-upload-panel__assignment">{person
      ? `本次选择的文件都会放入${person.displayName}的档案，以你选择的成员为准。`
      : '可以先保存文件，选择成员后再自动整理。'}</p>
    {person && !aiConnected && onConnectAi && (
      <div className="info-callout compact report-upload-panel__ai-guide" role="status">
        <Sparkles size={20} aria-hidden="true" />
        <div>
          <strong>尚未连接 {aiServiceLabel}</strong>
          <p>你可以现在先连接 AI 服务以自动整理报告，或先将原件保存到本机，稍后连接再继续。</p>
        </div>
        <button type="button" className="secondary-button" onClick={onConnectAi}>
          立即连接 AI 服务
        </button>
      </div>
    )}
    <div className="report-upload-panel__files">
      <div><FileText size={24} aria-hidden="true" /><span><strong>拖入 PDF、图片、DOCX 或 TXT</strong>
        <small>{person ? '支持在确认授权范围后自动读取报告并更新健康看板，也可仅保存到本机原件库。' : '原件保存在本机，暂不进行 AI 处理。'}最多一次 100 份，每份不超过 100MB。</small></span></div>
      <button className="primary-button" onClick={() => onImport(person?.id ?? null)}><Upload size={18} aria-hidden="true" />{person ? '上传并整理' : '选择文件并保存'}</button>
    </div>
  </section>;
}
