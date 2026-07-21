import { defineConfig } from 'vitepress'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const docsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 폴더 안의 md 파일을 파일명 순으로 읽어 사이드바 항목을 만든다.
// 제목은 문서의 첫 번째 "# 제목"에서 가져오고, 없으면 파일명을 쓴다.
// 새 글 추가 = md 파일 저장만 하면 됨 (config 수정 불필요).
function sidebarFromDir(dir: string, includeIndex = false) {
  return fs
    .readdirSync(path.join(docsDir, dir))
    .filter((f) => f.endsWith('.md') && (includeIndex || f !== 'index.md'))
    .sort()
    .map((f) => {
      const src = fs.readFileSync(path.join(docsDir, dir, f), 'utf-8')
      const heading = src.match(/^#\s+(.+?)\s*$/m)
      const name = f.replace(/\.md$/, '')
      return {
        text: heading ? heading[1] : name,
        link: `/${dir}/${name === 'index' ? '' : name}`,
      }
    })
}

export default defineConfig({
  lang: 'ko-KR',
  title: '개발책',
  description: '노베이스 직장인의 앱 개발 기록',
  base: '/dev-book/',
  cleanUrls: true,

  themeConfig: {
    nav: [
      { text: '개발일지', link: '/journal/day-01' },
      { text: '개념 사전', link: '/concepts/' },
    ],

    sidebar: [
      { text: '1부 · 개발일지', items: sidebarFromDir('journal') },
      { text: '2부 · 개념 사전', items: sidebarFromDir('concepts', true) },
    ],

    search: { provider: 'local' },

    docFooter: { prev: '이전 페이지', next: '다음 페이지' },
    outline: { label: '이 페이지 목차' },
    sidebarMenuLabel: '목차',
    returnToTopLabel: '맨 위로',
    darkModeSwitchLabel: '다크 모드',
    lightModeSwitchTitle: '라이트 모드로 전환',
    darkModeSwitchTitle: '다크 모드로 전환',
  },
})
