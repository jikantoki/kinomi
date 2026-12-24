// 夜間実行の切り上げ報告（v0.5）。
// 未検証・失敗を隠さないことが目的。完了と言えるのは検証証拠があるものだけ。

const STATUS_LABELS = {
  completed: '完了（検証済み）',
  'completed-unverified': '完了扱い（未検証あり）',
  failed: '失敗',
  exhausted: '失敗（ステップ上限で切り上げ）',
  running: '実行中・中断',
  queued: '未着手',
  pending: '未着手',
  'not-started': '未着手',
};

export function categorizeStatus(status) {
  if (status === 'completed') return 'completed';
  if (status === 'completed-unverified') return 'completedUnverified';
  if (status === 'failed' || status === 'exhausted') return 'failed';
  if (status === 'queued' || status === 'pending' || status === 'not-started') return 'pending';
  return 'other';
}

export function countByCategory(tasks = []) {
  const counts = { total: tasks.length, completed: 0, completedUnverified: 0, failed: 0, pending: 0, other: 0 };
  for (const task of tasks) counts[categorizeStatus(task?.status)]++;
  return counts;
}

/**
 * キュー実行結果の集計と1行サマリー（webhook通知用）。
 * results はタスク状態の配列（status を持つオブジェクト）。
 */
export function summarizeQueueRun(results = []) {
  const counts = countByCategory(results);
  const parts = [`全${counts.total}件`];
  if (counts.completed) parts.push(`完了${counts.completed}`);
  if (counts.completedUnverified) parts.push(`未検証完了${counts.completedUnverified}`);
  if (counts.failed) parts.push(`失敗${counts.failed}`);
  if (counts.pending) parts.push(`未着手${counts.pending}`);
  if (counts.other) parts.push(`その他${counts.other}`);
  const line = `Kinomi夜間実行: ${parts.join(' / ')}`
    + (counts.failed || counts.completedUnverified ? '（要確認あり）' : '');
  return { ...counts, line, summary: line };
}

function truncate(text, max = 2000) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n…（以下省略、全${s.length}文字）` : s;
}

function codeBlock(text, lang = '') {
  const body = truncate(text).replace(/```/g, "'''");
  return '```' + lang + '\n' + body + '\n```';
}

function taskSection(task, index) {
  const label = STATUS_LABELS[task.status] || `不明（${task.status || 'statusなし'}）`;
  const lines = [];
  lines.push(`### ${index + 1}. [${label}] ${truncate(task.instruction || '(指示なし)', 120)}`);
  lines.push('');
  lines.push(`- ID: \`${task.id || '-'}\` / フェーズ: ${task.phase || '-'} / ステップ: ${task.steps ?? '-'} / リトライ: ${task.retries ?? '-'}`);

  const summary = task.result?.summary;
  lines.push(`- 要約: ${summary ? truncate(summary, 1000) : '（要約なし）'}`);

  const changed = task.changedFiles || [];
  lines.push(`- 変更ファイル: ${changed.length ? changed.map((f) => `\`${f}\``).join(', ') : 'なし'}`);

  const evidence = task.evidence || [];
  if (evidence.length) {
    lines.push('- 検証証拠:');
    for (const e of evidence) {
      lines.push(`  - ${e.ok ? '✅ 成功' : '❌ 失敗'} \`${truncate(e.command, 200)}\`${e.exitCode !== undefined ? ` (exit ${e.exitCode})` : ''}`);
    }
  } else {
    lines.push('- 検証証拠: **なし**（検証コマンドの成功記録がありません）');
  }

  const unverified = task.result?.unverified || [];
  if (unverified.length) {
    lines.push('- ⚠️ 未検証事項:');
    for (const u of unverified) lines.push(`  - ${truncate(u, 500)}`);
  }

  const failures = task.failures || [];
  if (failures.length) {
    lines.push(`- 失敗記録（${failures.length}件）:`);
    for (const f of failures.slice(-5)) {
      lines.push(`  - \`${truncate(f.command || f.message || '', 200)}\``);
      if (f.output) lines.push(codeBlock(f.output, 'text'));
    }
    if (failures.length > 5) lines.push(`  - …ほか${failures.length - 5}件（直近5件のみ表示）`);
  }

  if (task.diffSummary) {
    lines.push('- diff要約:');
    lines.push(codeBlock(task.diffSummary, 'text'));
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * 夜間実行の切り上げ報告Markdownを生成する。
 * tasks: src/agent.js のタスク状態配列。
 */
export function buildHandoverReport(tasks = [], { title = 'Kinomi 夜間実行 切り上げ報告', generatedAt = new Date() } = {}) {
  const counts = countByCategory(tasks);
  const at = generatedAt instanceof Date ? generatedAt.toISOString() : String(generatedAt);
  const lines = [];

  lines.push(`# ${title}`);
  lines.push('');
  lines.push(`生成: ${at}`);
  lines.push('');
  lines.push('## 集計');
  lines.push('');
  lines.push('| 区分 | 件数 |');
  lines.push('|---|---:|');
  lines.push(`| 全体 | ${counts.total} |`);
  lines.push(`| 完了（検証済み） | ${counts.completed} |`);
  lines.push(`| 完了扱い（未検証あり） | ${counts.completedUnverified} |`);
  lines.push(`| 失敗（切り上げ含む） | ${counts.failed} |`);
  lines.push(`| 未着手 | ${counts.pending} |`);
  if (counts.other) lines.push(`| 実行中・中断・その他 | ${counts.other} |`);
  lines.push('');

  const attention = tasks.filter((t) => {
    const c = categorizeStatus(t.status);
    return c === 'failed' || c === 'completedUnverified' || c === 'other'
      || (t.result?.unverified || []).length > 0;
  });
  lines.push('## 要確認');
  lines.push('');
  if (!attention.length) {
    lines.push('要確認事項はありません。全タスクが検証証拠つきで完了しています。');
  } else {
    lines.push('以下は未検証・失敗・中断を含むため、内容を確認してください。完了として扱わないでください。');
    lines.push('');
    for (const task of attention) {
      const label = STATUS_LABELS[task.status] || task.status || '不明';
      const unverified = task.result?.unverified || [];
      lines.push(`- [${label}] ${truncate(task.instruction || '(指示なし)', 100)}`
        + (unverified.length ? ` — 未検証: ${unverified.map((u) => truncate(u, 100)).join(' / ')}` : ''));
    }
  }
  lines.push('');

  lines.push('## タスク詳細');
  lines.push('');
  if (!tasks.length) {
    lines.push('タスクはありません。');
    lines.push('');
  } else {
    tasks.forEach((task, i) => lines.push(taskSection(task, i)));
  }

  return lines.join('\n');
}
