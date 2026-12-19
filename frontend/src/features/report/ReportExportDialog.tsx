import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Task } from '../../api';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { copyToClipboard } from '../../lib/clipboard';
import { areaLabel, typeLabel } from '../../lib/labels';
import { statusLabels } from '../tasks/status';
import { reportCsv, reportFileName, reportMarkdown, type ReportMeta } from './report-export';
import { buildReport, formatGeneratedAt, groupReportTasks, headline } from './report-model';

type Format = 'pdf' | 'markdown' | 'csv';
const formats: Array<{ value: Format; title: string; hint: string; action: string }> = [
  { value: 'pdf', title: 'PDF', hint: 'Para enviar ou imprimir. Escolha "Salvar como PDF" na janela de impressão.', action: 'Gerar PDF' },
  { value: 'markdown', title: 'Markdown', hint: 'Para colar em documentos, issues ou chat.', action: 'Baixar Markdown' },
  { value: 'csv', title: 'CSV', hint: 'Todas as tarefas em uma planilha.', action: 'Baixar CSV' }
];

function download(content: string, fileName: string, type: string) {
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
  const report = buildReport(tasks, meta.generatedAt);
  return <article className="print-report text-[10.5pt] text-ink">
    <header className="border-b-2 border-ink pb-3">
      <h1 className="text-[18pt] font-extrabold">{meta.projectName} — Relatório do projeto</h1>
      <p className="text-muted-strong">Dados de {formatGeneratedAt(meta.generatedAt)} · todo o histórico, sem arquivadas</p>
    </header>
    <p className="my-5 text-[13pt] font-bold">{headline(report)}</p>
    <dl className="grid grid-cols-5 gap-2">
      {[['Conclusão', `${report.percent}%`], ['Pendentes', report.counts.pendente], ['Em execução', report.counts.em_execucao], ['Em revisão', report.counts.em_revisao], ['Bloqueadas', report.counts.bloqueada]].map(([label, value]) =>
        <div key={label} className="rounded-ui-md border border-line-strong p-2"><dt className="text-muted-strong">{label}</dt><dd className="text-[18pt] font-extrabold">{value}</dd></div>)}
    </dl>
    <PrintSection title="Progresso por área" empty="Sem tarefas." items={report.areas.map(area => `${area.label}: ${area.completed} de ${area.scope} (${area.percent}%)`)} />
    <PrintSection title="Entregas recentes" empty="Nenhuma tarefa concluída ainda." items={report.delivered.slice(0, 6).map(task => task.name)} />
    <PrintSection title="Próximas na fila" empty="Não há tarefas na fila." items={report.upNext.slice(0, 5).map(task => task.name)} />
    {includeAll && groupReportTasks(tasks, 'status', meta.featureNames).map(group => <PrintSection key={group.key} title={`${statusLabels[group.key] ?? group.key} (${group.tasks.length})`} empty=""
      items={group.tasks.map(task => `${task.name} — ${typeLabel(task.type ?? 'feature')}, ${areaLabel(task.area)}`)} />)}
  </article>;
}

export function ReportExportDialog({ tasks, meta, onClose }: { tasks: Task[]; meta: ReportMeta; onClose: () => void }) {
  const [format, setFormat] = useState<Format>('pdf');
  const [includeAll, setIncludeAll] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [feedback, setFeedback] = useState('');

  // Imprime só depois que a versão para papel está no DOM; o título vira o nome sugerido do PDF.
  useEffect(() => {
    if (!printing) return;
    const title = document.title;
    const done = () => setPrinting(false);
    document.title = reportFileName(meta);
    document.body.classList.add('printing-report');
    window.addEventListener('afterprint', done);
    window.print();
    return () => {
      window.removeEventListener('afterprint', done);
      document.body.classList.remove('printing-report');
      document.title = title;
    };
  }, [printing]);

  function run() {
    if (format === 'pdf') setPrinting(true);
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
