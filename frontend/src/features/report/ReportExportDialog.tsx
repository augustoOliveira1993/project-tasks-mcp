import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { Task } from '../../api';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { copyToClipboard } from '../../lib/clipboard';
import { reportContent, reportCsv, reportFileName, reportMarkdown, reportPptxSlides, type ReportMeta } from './report-export';
import { buildPptx } from './report-pptx';
import { formatGeneratedAt } from './report-model';
import { usePrint } from './use-print';

type Format = 'pdf' | 'pptx' | 'markdown' | 'csv';
const formats: Array<{ value: Format; title: string; hint: string; action: string }> = [
  { value: 'pdf', title: 'PDF', hint: 'Para enviar ou imprimir. Escolha "Salvar como PDF" na janela de impressão.', action: 'Gerar PDF' },
  { value: 'pptx', title: 'Apresentação (PPTX)', hint: 'Slides com texto editável.', action: 'Baixar PPTX' },
  { value: 'markdown', title: 'Markdown', hint: 'Para colar em documentos, issues ou chat.', action: 'Baixar Markdown' },
  { value: 'csv', title: 'CSV', hint: 'Todas as tarefas em uma planilha.', action: 'Baixar CSV' }
];

function download(content: string | Blob, fileName: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function PrintSection({ title, items, empty }: { title: string; items: string[]; empty: string }) {
  return <section className="mt-6">
    <h2 className="mb-2 break-after-avoid text-[13pt] font-bold">{title}</h2>
    {items.length ? <ul>{items.map((item, index) => <li key={index} className="break-inside-avoid border-t border-line py-1.5">{item}</li>)}</ul> : <p>{empty}</p>}
  </section>;
}

/** Versão para papel: só aparece na impressão (ver `.print-report` em styles.css). */
export function PrintReport({ tasks, meta, includeAll }: { tasks: Task[]; meta: ReportMeta; includeAll: boolean }) {
  const content = reportContent(tasks, meta, includeAll);
  return <article className="print-report text-[10.5pt] text-ink">
    <header className="border-b-2 border-ink pb-3">
      <h1 className="text-[18pt] font-extrabold">{meta.projectName} — Relatório do projeto</h1>
      <p className="text-muted-strong">Dados de {formatGeneratedAt(meta.generatedAt)} · {content.period.toLowerCase()}, sem arquivadas</p>
    </header>
    {content.headline && <p className="my-5 text-[13pt] font-bold">{content.headline}</p>}
    {content.blocks.map(block => <PrintSection key={block.title} title={block.title} items={block.items} empty={block.empty} />)}
    {content.groups.map(group => <PrintSection key={group.title} title={group.title} items={group.items} empty="" />)}
  </article>;
}

export function ReportExportDialog({ tasks, meta, onClose }: { tasks: Task[]; meta: ReportMeta; onClose: () => void }) {
  const [format, setFormat] = useState<Format>('pdf');
  const [includeAll, setIncludeAll] = useState(meta.config?.sections.tasks ?? false);
  const [printing, setPrinting] = useState(false);
  const [feedback, setFeedback] = useState('');

  usePrint(printing, reportFileName(meta), () => setPrinting(false));

  async function downloadPptx() {
    setFeedback('');
    try { download(await buildPptx(reportPptxSlides(tasks, meta, includeAll)), reportFileName(meta, 'pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation'); }
    catch { setFeedback('Não foi possível gerar o PPTX.'); }
  }

  function run() {
    if (format === 'pdf') setPrinting(true);
    else if (format === 'pptx') void downloadPptx();
    else if (format === 'markdown') download(reportMarkdown(tasks, meta, includeAll), reportFileName(meta, 'md'), 'text/markdown;charset=utf-8');
    else download(reportCsv(tasks, meta), reportFileName(meta, 'csv'), 'text/csv;charset=utf-8');
  }

  async function copy() {
    setFeedback(await copyToClipboard(reportMarkdown(tasks, meta, includeAll)) ? 'Resumo copiado.' : 'Não foi possível copiar.');
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Exportar relatório</DialogTitle>
        <DialogDescription>{meta.projectName} · {tasks.length} tarefa(s)</DialogDescription>
      </DialogHeader>
      <fieldset className="grid gap-2">
        <legend className="sr-only">Formato</legend>
        {formats.map(option => <label key={option.value} className="flex cursor-pointer items-start gap-3 rounded-ui-md border border-line-strong p-3 has-checked:border-primary has-checked:bg-accent">
          <input type="radio" name="report-format" className="mt-0.5 size-4 accent-primary" checked={format === option.value} onChange={() => setFormat(option.value)} />
          <span><span className="block text-ui-md font-semibold">{option.title}</span><span className="text-ui-sm text-muted-strong">{option.hint}</span></span>
        </label>)}
      </fieldset>
      {format !== 'csv' && <label className="flex min-h-11 cursor-pointer items-center gap-3 text-ui-md">
        <input type="checkbox" className="size-4 accent-primary" checked={includeAll} onChange={event => setIncludeAll(event.target.checked)} />
        Incluir a lista com todas as tarefas
      </label>}
      <p className="min-h-4 text-ui-sm text-muted-strong" role="status">{feedback}</p>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => void copy()}>Copiar resumo</Button>
        <Button type="button" onClick={run}>{formats.find(option => option.value === format)!.action}</Button>
      </DialogFooter>
    </DialogContent>
    {printing && createPortal(<PrintReport tasks={tasks} meta={meta} includeAll={includeAll} />, document.body)}
  </Dialog>;
}
