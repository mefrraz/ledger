/**
 * Fila FIFO em processo para tarefas que nao devem bloquear a resposta HTTP
 * (v10.13: envio de convites em segundo plano no POST /api/v1/trabalhadores).
 *
 * Garantias:
 * - a tarefa so comeca num `setImmediate`, depois de a rota devolver a
 *   resposta; a resposta nao espera pelo transporte de email;
 * - execucao sequencial (uma tarefa de cada vez) para nao abrir dezenas de
 *   ligacoes SMTP em simultaneo num bulk;
 * - erros sao registados e nunca derrubam o processo nem a tarefa seguinte;
 * - best-effort: se o processo terminar antes de a tarefa correr, o registo
 *   `pending` em `email_log` fica visivel e o convite pode ser reenviado
 *   (`resend-invite`/`invite-link`).
 */
interface QueueTask {
  label: string;
  run: () => Promise<void>;
}

const queue: QueueTask[] = [];
const idleWaiters: (() => void)[] = [];
let running = false;
let scheduled = false;

function resolveIdle(): void {
  if (running || scheduled || queue.length > 0) return;
  const waiters = idleWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (queue.length > 0) {
      const task = queue.shift()!;
      try {
        await task.run();
      } catch (error) {
        console.error(
          `[background] falha na tarefa "${task.label}":`,
          error instanceof Error ? error.message : "erro"
        );
      }
    }
  } finally {
    running = false;
    resolveIdle();
  }
}

function scheduleDrain(): void {
  if (running || scheduled) return;
  scheduled = true;
  setImmediate(() => {
    scheduled = false;
    void drain();
  });
}

/** Enfileira uma tarefa de fundo (nao bloqueia o chamador). */
export function enqueueBackgroundTask(label: string, run: () => Promise<void>): void {
  queue.push({ label, run });
  scheduleDrain();
}

/**
 * Espera que a fila fique vazia e sem tarefas em execucao.
 * Usado pelos testes e por um encerramento controlado; em producao a rota nao
 * espera por esta funcao.
 */
export function flushBackgroundQueue(): Promise<void> {
  if (!running && !scheduled && queue.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
  });
}
