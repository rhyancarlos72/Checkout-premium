import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, FolderOpen, XCircle } from 'lucide-react';
import { useState } from 'react';
import { Button, Card, Field, Input } from '@/components/ui';
import { adminApi, ApiError } from '@/lib/api';
import { dateTime } from '@/lib/format';

type Toast = { ok: (m: string) => void; err: (m: string) => void };
type Google = { configured: boolean; masked: string; savedAt: string | null };

/** Integrações → Google Drive: chave de API (só leitura) para montar a área de membros pelas pastas do Drive. */
export function GoogleDriveCard({ toast }: { toast: Toast }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['integrations', 'google'], queryFn: () => adminApi.get<Google>('/integrations/google') });
  const [key, setKey] = useState('');
  const [folder, setFolder] = useState('');
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const fail = (e: unknown) => toast.err(e instanceof ApiError ? e.message : 'Erro');
  const save = useMutation({
    mutationFn: (driveApiKey: string) => adminApi.put<{ message: string }>('/integrations/google', { driveApiKey }),
    onSuccess: (r) => (toast.ok(r.message), setKey(''), qc.invalidateQueries({ queryKey: ['integrations', 'google'] })),
    onError: fail,
  });
  const test = useMutation({
    mutationFn: () => adminApi.post<{ ok: boolean; message: string }>('/integrations/google/test', { folder: folder.trim() || null }),
    onSuccess: setResult,
    onError: fail,
  });
  const g = q.data;
  return (
    <Card
      title="Google Drive (área de membros)"
      action={g?.configured ? <span className="inline-flex items-center gap-1 text-sm font-medium text-emerald-600"><CheckCircle2 className="h-4 w-4" /> Conectado</span> : <span className="inline-flex items-center gap-1 text-sm font-medium text-zinc-500"><XCircle className="h-4 w-4" /> Não configurado</span>}
    >
      <div className="space-y-3 text-sm">
        <p className="text-zinc-600">Chave de API do Google (só leitura). Com ela, você cola o link de uma pasta do Drive e a área de membros é montada pelas subpastas e arquivos. As pastas precisam estar compartilhadas como “Qualquer pessoa com o link”. A chave fica só no servidor.</p>
        {g?.configured && <p className="text-xs text-zinc-500">Chave salva: <span className="font-mono">{g.masked}</span>{g.savedAt ? ` · ${dateTime(g.savedAt)}` : ''}</p>}
        <form className="flex flex-col gap-2 sm:flex-row" onSubmit={(e) => (e.preventDefault(), key.trim() && save.mutate(key.trim()))}>
          <Input type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} placeholder={g?.configured ? 'Colar nova chave para trocar' : 'Cole aqui a chave de API (AIza…)'} aria-label="Chave de API do Google" className="font-mono" />
          <Button type="submit" className="shrink-0" loading={save.isPending} disabled={!key.trim()}>Salvar e testar</Button>
        </form>
        {g?.configured && (
          <>
            <Field label="Testar com uma pasta (opcional)">
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="https://drive.google.com/drive/folders/…" icon={<FolderOpen className="h-4 w-4" />} />
                <Button type="button" variant="secondary" className="shrink-0" loading={test.isPending} onClick={() => test.mutate()}>Testar</Button>
              </div>
            </Field>
            {result && <p className={result.ok ? 'rounded-lg bg-emerald-50 px-3 py-2 text-emerald-700' : 'rounded-lg bg-red-50 px-3 py-2 text-red-700'}>{result.message}</p>}
            <button type="button" className="text-xs font-semibold text-zinc-500 underline" onClick={() => confirm('Remover a chave do Google Drive?') && save.mutate('')}>Remover chave</button>
          </>
        )}
      </div>
    </Card>
  );
}
