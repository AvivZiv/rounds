// One quiz: read set -> prompt -> Claude (your subscription, via claude -p) -> checked questions.
import { askClaude } from './claude-cli.mjs';
import { QUIZ_SYSTEM, quizPrompt, validateQuiz, readSet, parseJSON } from './quiz-prompt.mjs';

/**
 * @param {{topic:string, note?:string, level?:string}} item
 * @param {object[]} allNodes every tree node of the topic (with visited_at)
 */
export async function generateQuiz(item, allNodes) {
  const { nodes, fallback, visitedCount } = readSet(allNodes);
  if (nodes.length < 4) throw new Error('This topic has too little content for a quiz yet.');
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) { // one retry if too few questions survive checking
    try {
      const r = await askClaude(quizPrompt({ ...item, nodes }), { system: QUIZ_SYSTEM, timeoutMs: 240_000 });
      const data = r.data && r.data.questions ? r.data : parseJSON(r.data);
      const quiz = validateQuiz(data, nodes);
      return { ...quiz, basedOn: nodes.length, visitedCount, fallback, model: r.model };
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
