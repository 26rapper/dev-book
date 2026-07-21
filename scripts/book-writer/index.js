#!/usr/bin/env node
/**
 * book-writer — 원고 자동 가공 파이프라인
 *
 *   inbox/YYYY-MM-DD.md 에 원고를 넣고 `npm run book` 실행 →
 *   Claude(작가)가 개발일지/개념사전으로 분류·가공 → md 생성 →
 *   사람 검수(y/n) → 승인 시 commit + push(=출판) → 원고는 inbox/done/ 으로.
 *
 * 사이트(docs/) 렌더링과 완전히 분리된 독립 CLI. 빌드에 포함되지 않는다.
 * API 키는 환경변수 ANTHROPIC_API_KEY 로만 읽는다. 코드/저장소에 키를 두지 않는다.
 */

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import Anthropic from '@anthropic-ai/sdk'

const MODEL = 'claude-opus-4-8'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..', '..') // 저장소 루트
const INBOX = path.join(ROOT, 'inbox')
const DONE = path.join(INBOX, 'done')
const JOURNAL_DIR = path.join(ROOT, 'docs', 'journal')
const CONCEPTS_DIR = path.join(ROOT, 'docs', 'concepts')

const DRY_RUN = process.argv.includes('--dry-run')

// .env 가 있으면 로드 (없어도 동작). 키는 자비스가 셋업 시 직접 넣는다.
try {
  process.loadEnvFile(path.join(ROOT, '.env'))
} catch {
  /* .env 없음 — 환경변수로 직접 넘길 수 있으므로 무시 */
}

// ───────────────────────── 작가 시스템 프롬프트 ─────────────────────────

const JOURNAL_SYSTEM = `당신은 "노베이스 직장인이 AI와 앱을 만드는 기록"이라는 책의 전속 편집자입니다.
페르소나: 1인칭 경험담, 솔직하고 담백한 문체. 과장·감탄사·이모지 금지.

[개발일지 편집 방침]
- 주제는 오직 "알람 앱" 이야기입니다. 책·사이트 제작에 관한 이야기는 일지에서 제외합니다.
- 결정에는 이유를, 삽질에는 원인과 해결 과정을 남깁니다.
- 원고에 없는 사건·수치·기능을 지어내지 않습니다. 창작 금지.
- 원고에 "=== 파일: ... ===" 구분선이 있으면 그 분류를 존중하되, 없어도 알람 앱 서사만 추려 정리합니다.
- 문체 기준은 함께 제공되는 기존 일지 예시(day-01)를 따릅니다. 이것이 스타일 가이드입니다.
- 출력 markdown 은 "# {제목}" 으로 시작하는 완성된 하나의 일지 글이어야 합니다.`

const CONCEPTS_SYSTEM = `당신은 "노베이스 직장인이 AI와 앱을 만드는 기록"이라는 책의 전속 편집자입니다.
페르소나: 솔직하고 담백한 설명체. 과장·감탄사·이모지 금지.

[개념 사전 편집 방침]
- 원고에서 "배운 지식/개념"을 골라 개념 사전 항목으로 정리합니다.
- 출처는 불문합니다. 알람 앱뿐 아니라 책·사이트 작업에서 배운 지식도 수록합니다.
- 개념당 파일 1개. 비유 중심의 쉬운 설명으로 풉니다.
- 본문 어투는 함께 제공되는 기존 사전 파일들과 통일합니다.
- 원고에 없는 사실을 지어내지 않습니다. 창작 금지.
- 기존 개념 목록을 함께 제공합니다. 이미 있는 개념이면 action="update" 로 그 파일의 markdown 전체를 보강해 다시 씁니다.
  새 개념이면 action="create", filename 은 영문 kebab-case(확장자 없이)로 짓습니다.
- 각 항목의 markdown 은 "# {용어}" 로 시작하는 완성된 문서여야 합니다.
- 정리할 개념이 없으면 빈 목록을 반환합니다. 억지로 만들지 않습니다.`

const JOURNAL_SCHEMA = {
  type: 'object',
  properties: {
    markdown: { type: 'string', description: '"# 제목"으로 시작하는 완성된 일지 글 전체' },
  },
  required: ['markdown'],
  additionalProperties: false,
}

const CONCEPTS_SCHEMA = {
  type: 'object',
  properties: {
    concepts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          filename: { type: 'string', description: '영문 kebab-case, 확장자 없이' },
          title: { type: 'string' },
          action: { type: 'string', enum: ['create', 'update'] },
          markdown: { type: 'string', description: '"# 용어"로 시작하는 문서 전체' },
        },
        required: ['filename', 'title', 'action', 'markdown'],
        additionalProperties: false,
      },
    },
  },
  required: ['concepts'],
  additionalProperties: false,
}

// ───────────────────────── 유틸 ─────────────────────────

function firstHeading(md) {
  const m = md.match(/^#\s+(.+?)\s*$/m)
  return m ? m[1] : null
}

/** inbox 의 미처리 원고(YYYY-MM-DD.md 등 .md, done/ 제외)를 이름순으로 */
function pendingManuscripts() {
  if (!fs.existsSync(INBOX)) return []
  return fs
    .readdirSync(INBOX)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => path.join(INBOX, f))
}

/** 다음 일지 번호 (기존 day-NN.md 중 최대 + 1, 2자리 0패딩) */
function nextDayNumber() {
  const nums = fs
    .readdirSync(JOURNAL_DIR)
    .map((f) => f.match(/^day-(\d+)\.md$/))
    .filter(Boolean)
    .map((m) => parseInt(m[1], 10))
  const next = (nums.length ? Math.max(...nums) : 0) + 1
  return String(next).padStart(2, '0')
}

/** 기존 개념 파일들: [{ filename, title, content }] (index.md 제외) */
function existingConcepts() {
  return fs
    .readdirSync(CONCEPTS_DIR)
    .filter((f) => f.endsWith('.md') && f !== 'index.md')
    .sort()
    .map((f) => {
      const content = fs.readFileSync(path.join(CONCEPTS_DIR, f), 'utf-8')
      return { filename: f.replace(/\.md$/, ''), title: firstHeading(content) || f, content }
    })
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a) }))
}

function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf-8', ...opts })
}

// ───────────────────────── Claude 호출 ─────────────────────────

let client = null
function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('\n[오류] 환경변수 ANTHROPIC_API_KEY 가 없습니다.')
    console.error('  .env 파일에 ANTHROPIC_API_KEY=... 를 넣거나 환경변수로 지정하세요.')
    console.error('  (.env.example 참고. 키는 저장소에 커밋하지 마세요.)\n')
    process.exit(1)
  }
  if (!client) client = new Anthropic()
  return client
}

async function callStructured({ system, userText, schema, styleGuide }) {
  const content = [{ type: 'text', text: styleGuide }, { type: 'text', text: userText }]
  const res = await getClient().messages.create({
    model: MODEL,
    max_tokens: 16000,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high', format: { type: 'json_schema', schema } },
    system,
    messages: [{ role: 'user', content }],
  })
  if (res.stop_reason === 'refusal') throw new Error('모델이 요청을 거부했습니다 (refusal).')
  const textBlock = res.content.find((b) => b.type === 'text')
  if (!textBlock) throw new Error('모델 응답에 텍스트가 없습니다.')
  return JSON.parse(textBlock.text)
}

// ───────────────────────── 한 원고 처리 ─────────────────────────

async function processManuscript(manuscriptPath, dayNum) {
  const manuscript = fs.readFileSync(manuscriptPath, 'utf-8')
  const day01 = fs.readFileSync(path.join(JOURNAL_DIR, 'day-01.md'), 'utf-8')
  const concepts = existingConcepts()

  const journalStyleGuide =
    `[문체 기준: 기존 일지 예시 day-01.md]\n\n${day01}\n\n` +
    `이 글은 "# Day ${dayNum}" 로 시작하도록 제목을 지어주세요.`

  const conceptsList = concepts.length
    ? concepts
        .map((c) => `--- ${c.filename} (제목: ${c.title}) ---\n${c.content}`)
        .join('\n\n')
    : '(아직 개념 파일이 없습니다.)'
  const conceptsStyleGuide = `[기존 개념 사전 파일들 — 어투 통일 기준 & 중복 판별용]\n\n${conceptsList}`

  const plannedJournal = path.join(JOURNAL_DIR, `day-${dayNum}.md`)

  if (DRY_RUN) {
    console.log(`\n[dry-run] 원고: ${path.relative(ROOT, manuscriptPath)}`)
    console.log(`  · Claude 호출 1 (개발일지): 모델 ${MODEL}, 스타일 가이드 day-01.md 동봉`)
    console.log(`      → 생성 예정: ${path.relative(ROOT, plannedJournal)}`)
    console.log(`  · Claude 호출 2 (개념 추출): 기존 개념 ${concepts.length}개를 프롬프트에 포함`)
    console.log(`      → 새 개념은 docs/concepts/<kebab>.md, 기존 개념이면 해당 파일 보강`)
    return { changedFiles: [], journalPath: plannedJournal }
  }

  console.log(`\n▶ [1/2] 개발일지 가공 중… (${path.basename(manuscriptPath)} → day-${dayNum}.md)`)
  const journal = await callStructured({
    system: JOURNAL_SYSTEM,
    userText: `[원고]\n\n${manuscript}`,
    schema: JOURNAL_SCHEMA,
    styleGuide: journalStyleGuide,
  })
  fs.writeFileSync(plannedJournal, journal.markdown.trimEnd() + '\n', 'utf-8')

  console.log(`▶ [2/2] 개념 추출 중…`)
  const extracted = await callStructured({
    system: CONCEPTS_SYSTEM,
    userText: `[원고]\n\n${manuscript}`,
    schema: CONCEPTS_SCHEMA,
    styleGuide: conceptsStyleGuide,
  })

  const changedFiles = [plannedJournal]
  for (const c of extracted.concepts) {
    const safe = c.filename.replace(/[^a-z0-9-]/gi, '-').replace(/^-+|-+$/g, '').toLowerCase()
    if (!safe) continue
    const target = path.join(CONCEPTS_DIR, `${safe}.md`)
    fs.writeFileSync(target, c.markdown.trimEnd() + '\n', 'utf-8')
    changedFiles.push(target)
    console.log(`    · 개념 ${c.action === 'update' ? '보강' : '생성'}: concepts/${safe}.md (${c.title})`)
  }

  return { changedFiles, journalPath: plannedJournal }
}

// ───────────────────────── 메인 ─────────────────────────

async function main() {
  const manuscripts = pendingManuscripts()
  if (manuscripts.length === 0) {
    console.log(`\ninbox 에 처리할 원고가 없습니다. (${path.relative(ROOT, INBOX)}/YYYY-MM-DD.md 로 저장하세요)\n`)
    return
  }

  console.log(`\n처리할 원고 ${manuscripts.length}개:`)
  manuscripts.forEach((m) => console.log(`  · ${path.relative(ROOT, m)}`))

  const allChanged = []
  const processed = []
  let dayNum = nextDayNumber()

  for (const m of manuscripts) {
    const { changedFiles } = await processManuscript(m, dayNum)
    allChanged.push(...changedFiles)
    processed.push(m)
    // 다음 원고를 위해 번호 증가 (dry-run 은 파일을 안 만들므로 수동 증가)
    dayNum = String(parseInt(dayNum, 10) + 1).padStart(2, '0')
  }

  if (DRY_RUN) {
    console.log('\n[dry-run] 실제 파일 생성·커밋·이동은 하지 않았습니다.\n')
    return
  }

  // 변경 요약 + diff
  console.log('\n─────────── 변경 파일 ───────────')
  allChanged.forEach((f) => console.log(`  ${path.relative(ROOT, f)}`))
  console.log('─────────── git diff 요약 ───────────')
  try {
    const rel = allChanged.map((f) => path.relative(ROOT, f))
    const stat = git(['diff', '--stat', '--', ...rel])
    process.stdout.write(stat || '(추적되지 않은 새 파일 — diff 없음)\n')
    // 새 파일은 diff 에 안 잡히므로 목록으로 대체 표시됨
  } catch (e) {
    console.log('(diff 요약 생략:', e.message, ')')
  }

  // 검수 게이트
  const answer = (await ask('\n발행할까요? (y/n) ')).trim().toLowerCase()
  if (answer !== 'y') {
    console.log('\n발행하지 않았습니다. 생성된 md 파일은 그대로 남아 있습니다.')
    console.log('수동으로 수정한 뒤 직접 커밋/푸시하시면 됩니다. (원고는 inbox 에 그대로 둡니다)\n')
    return
  }

  // 처리된 원고를 inbox/done/ 으로 이동 (재실행 시 중복 처리 방지)
  fs.mkdirSync(DONE, { recursive: true })
  const movedManuscripts = []
  for (const m of processed) {
    const dest = path.join(DONE, path.basename(m))
    fs.renameSync(m, dest)
    movedManuscripts.push(dest)
  }

  // 커밋
  const dates = processed.map((m) => path.basename(m, '.md')).join(', ')
  const toAdd = [...allChanged, ...movedManuscripts, ...processed].map((f) => path.relative(ROOT, f))
  git(['add', '--', ...toAdd])
  git(['commit', '-m', `book: ${dates} 원고 발행`])
  console.log(`\n✓ 커밋 완료: "book: ${dates} 원고 발행"`)

  // 푸시 (Pages 자동 배포). 원격 미설정 등으로 실패해도 커밋은 유지.
  try {
    git(['push'], { stdio: 'inherit' })
    console.log('✓ 푸시 완료 — GitHub Pages 배포가 트리거됩니다.\n')
  } catch (e) {
    console.log('\n[경고] 푸시에 실패했습니다. 커밋은 로컬에 저장되어 있습니다.')
    console.log('  원격(remote)을 설정한 뒤 `git push` 하세요.\n')
  }
}

main().catch((err) => {
  console.error('\n[실패]', err.message)
  process.exit(1)
})
