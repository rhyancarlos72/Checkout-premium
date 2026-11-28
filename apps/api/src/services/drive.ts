import { fetchWithTimeout } from '../lib/core.js';
import { googleConfig } from './gateways.js';

/**
 * Google Drive (só leitura, pastas compartilhadas como "Qualquer pessoa com o link"), com a chave de API
 * salva em Integrações. Usado para montar a área de membros a partir das pastas.
 */
export const DRIVE_API = { base: 'https://www.googleapis.com/drive/v3' };

/** Id da pasta num link do Drive (…/folders/ID, …?id=ID). */
export function driveFolderId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !/^(drive|docs)\.google\.com$/.test(u.hostname)) return null;
  const id = u.pathname.match(/\/folders\/([A-Za-z0-9_-]{10,200})/)?.[1] ?? u.searchParams.get('id');
  return id && /^[A-Za-z0-9_-]{10,200}$/.test(id) ? id : null;
}

/** Explica o erro do Google em português. */
function explain(status: number, body: any) {
  const msg = String(body?.error?.message ?? '');
  if (/API key not valid|API_KEY_INVALID/i.test(msg)) return 'Chave inválida: copie de novo a chave de API no Google Cloud';
  if (/has not been used|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(msg)) return 'A Google Drive API não está ativada no projeto: Google Cloud → APIs e serviços → Biblioteca → Google Drive API → Ativar';
  if (/referer|IP address|API_KEY_.*BLOCKED|blocked/i.test(msg)) return 'A chave está restrita e bloqueou o servidor: em Restrições do aplicativo, libere o IP do servidor (ou deixe "Nenhuma")';
  if (status === 404) return 'Pasta não encontrada ou não compartilhada: no Drive, Compartilhar → "Qualquer pessoa com o link"';
  return `Google respondeu ${status}${msg ? `: ${msg.slice(0, 160)}` : ''}`;
}

export type DriveItem = { id: string; name: string; mimeType: string; size?: string };
/** Itens de uma pasta (subpastas e arquivos), em ordem de nome. */
export async function listDriveFolder(folderId: string, key = googleConfig().driveApiKey): Promise<DriveItem[]> {
  if (!key) throw new Error('Cadastre a chave do Google Drive em Integrações');
  const out: DriveItem[] = [];
  let pageToken = '';
  for (let i = 0; i < 20; i++) {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
    const url = `${DRIVE_API.base}/files?q=${q}&fields=nextPageToken,files(id,name,mimeType,size)&orderBy=name_natural&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true&key=${encodeURIComponent(key)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const r = await fetchWithTimeout(url, { timeoutMs: 15_000 });
    const body: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(explain(r.status, body));
    out.push(...((body.files ?? []) as DriveItem[]));
    pageToken = body.nextPageToken ?? '';
    if (!pageToken) break;
  }
  return out;
}

/** Testa a chave: com um link de pasta, lista a pasta; sem, confere se a chave e a API estão ativas. */
export async function testDriveKey(key: string, folderUrl?: string | null) {
  if (folderUrl) {
    const id = driveFolderId(folderUrl);
    if (!id) return { ok: false, message: 'Use o link de uma pasta do Drive (drive.google.com/drive/folders/…)' };
    try {
      const items = await listDriveFolder(id, key);
      const folders = items.filter((i) => i.mimeType === 'application/vnd.google-apps.folder').length;
      return { ok: true, message: `Chave funcionando: a pasta tem ${folders} subpasta(s) e ${items.length - folders} arquivo(s)` };
    } catch (e: any) {
      return { ok: false, message: String(e?.message ?? e) };
    }
  }
  // arquivo inexistente: chave boa + API ativa → 404; chave ruim → 400; API desligada → 403
  const r = await fetchWithTimeout(`${DRIVE_API.base}/files/teste-de-chave-inexistente?key=${encodeURIComponent(key)}`, { timeoutMs: 15_000 });
  const body: any = await r.json().catch(() => ({}));
  if (r.status === 404) return { ok: true, message: 'Chave funcionando e Google Drive API ativa' };
  return { ok: false, message: explain(r.status, body) };
}
