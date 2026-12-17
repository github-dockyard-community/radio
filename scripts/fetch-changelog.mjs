import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateArticles } from '../.github/extensions/changelog-reader/storage.mjs';
import { MonthlyStorage } from '../.github/extensions/changelog-reader/monthly-storage.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const dataDir = path.join(rootDir, 'data');
const CHANGELOG_FEED_URL = 'https://blog.github.com/changelog/feed/';

// Category mapping based on github-changelog-digest
const CATEGORY_MAP = [
  { name: 'Copilot', test: /copilot/i },
  { name: 'Models', test: /model|gpt|claude|grok|llama/i },
  { name: 'Project & Issues', test: /issues|projects|pull requests|planning/i },
  { name: 'Collaboration tools & Community engagement', test: /slack|teams|discussions|community/i },
  { name: 'Actions', test: /action|workflow|runner/i },
  { name: 'Codespaces', test: /codespace/i },
  { name: 'Packages', test: /package|npm|nuget|container registry/i },
  { name: 'Mobile', test: /mobile|ios|android/i },
  { name: 'Client apps', test: /desktop|cli/i },
  { name: 'Security', test: /security|codeql|secret|scanning|cve|vulnerability|advisory|ssh/i },
  { name: 'Administration & Enterprise', test: /enterprise|admin|scim|sso|managed/i },
  { name: 'Ecosystem & Accessibility', test: /ecosystem|accessibility/i },
  { name: 'Platform governance', test: /governance|compliance|audit/i },
  { name: 'Account management', test: /account|billing|subscription/i },
  { name: 'Miscellaneous', test: /.*/ }
];

export function mapCategory(categories, title) {
  const text = `${(categories || []).join(' ')} ${title || ''}`;
  for (const cat of CATEGORY_MAP) {
    if (cat.name === 'Miscellaneous') continue;
    if (cat.test.test(text)) return cat.name;
  }
  return 'Miscellaneous';
}

const HTML_ENTITIES = {
  amp: '&',
  apos: "'",
  bull: '•',
  ccedil: 'ç',
  copy: '©',
  gt: '>',
  hellip: '…',
  ldquo: '“',
  lsquo: '‘',
  lt: '<',
  mdash: '—',
  nbsp: '\u00a0',
  ndash: '–',
  quot: '"',
  rarr: '→',
  reg: '®',
  rdquo: '”',
  rsquo: '’',
  trade: '™'
};

function decodeHtmlEntities(text) {
  return text.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z][a-z\d]+);/gi, (entity, value) => {
    if (value[0] !== '#') return HTML_ENTITIES[value.toLowerCase()] ?? entity;
    const codePoint = value[1].toLowerCase() === 'x'
      ? Number.parseInt(value.slice(2), 16)
      : Number.parseInt(value.slice(1), 10);
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)) return entity;
    return String.fromCodePoint(codePoint);
  });
}

export function cleanHtmlToParagraphs(html) {
  if (!html) return [];
  let body = html
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<\/?(html|head|body)[^>]*>/gi, '')
    .replace(/<p class="post-meta">[\s\S]*?<\/p>/gi, '')
    .replace(/<p>The post <a[^>]*>.*?<\/a> appeared first on.*?<\/p>/gi, '')
    .trim();

  const blocks = [];
  const blockRegex = /<(p|h1|h2|h3|h4|li)[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = blockRegex.exec(body)) !== null) {
    const tag = match[1].toLowerCase();
    const content = match[2].trim();
    if (!content) continue;
    if (content.includes('appeared first on') && content.includes('The GitHub Blog')) continue;

    blocks.push({
      tag,
      enHtml: content,
      enText: decodeHtmlEntities(content.replace(/<[^>]+>/g, '')).trim()
    });
  }
  return blocks;
}

export function mergeChangelogArticles(existingArticles, refreshedArticles) {
  const existingById = new Map(existingArticles.map(article => [article.id, article]));
  const refreshedById = new Map(refreshedArticles.map(article => {
    const existing = existingById.get(article.id);
    // Match by content so inserted or removed blocks don't shift translations.
    const normalize = text => decodeHtmlEntities(String(text ?? '')).replace(/\s+/g, ' ').trim();
    const previousByText = new Map();
    for (const block of existing?.blocks || []) {
      const key = normalize(block.enText);
      if (!previousByText.has(key)) previousByText.set(key, []);
      previousByText.get(key).push(block.ja);
    }
    const titleJa = normalize(existing?.title) === normalize(article.title) ? existing.titleJa || '' : '';
    const blocks = article.blocks.map(block => {
      const ja = previousByText.get(normalize(block.enText))?.shift() || '';
      return { ...block, ja };
    });
    return [article.id, {
      ...article,
      titleJa,
      blocks,
      translated: Boolean(existing?.translated && titleJa && blocks.every(block => block.ja))
    }];
  }));
  const existingIds = new Set(existingArticles.map(article => article.id));
  const merged = existingArticles.map(existing => refreshedById.get(existing.id) || existing);

  for (const article of refreshedArticles) {
    if (!existingIds.has(article.id)) {
      merged.push(refreshedById.get(article.id));
      existingIds.add(article.id);
    }
  }

  return merged;
}

export async function fetchChangelogArticles({
  monthsBack = 4,
  maxPages = 30,
  verbose = false
} = {}) {
  const now = new Date();
  const stopDate = new Date(now.getFullYear(), now.getMonth() - monthsBack, 1);

  const refreshedArticles = [];
  let page = 1;
  let keepFetching = true;

  while (keepFetching && page <= maxPages) {
    const url = `${CHANGELOG_FEED_URL}?paged=${page}`;
    if (verbose) console.log(`[Changelog fetch] Page ${page}...`);

    let res;
    try {
      res = await fetch(url);
    } catch (err) {
      throw new Error(`RSSの${page}ページ目を取得できません: ${err.message}`, { cause: err });
    }

    if (!res.ok) {
      if (page > 1 && res.status === 404) break;
      throw new Error(`RSSの${page}ページ目を取得できません: HTTP ${res.status}`);
    }

    let xml;
    try {
      xml = await res.text();
    } catch (err) {
      throw new Error(`RSSの${page}ページ目の本文を読み込めません: ${err.message}`, { cause: err });
    }
    if (!/<rss\b[^>]*>[\s\S]*<channel\b[^>]*>[\s\S]*<\/channel>\s*<\/rss>\s*$/i.test(xml)) {
      throw new Error(`RSSの${page}ページ目がRSS XMLではありません (HTTP ${res.status}, ${res.headers.get('content-type') || 'Content-Typeなし'})。`);
    }
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    if ((xml.match(/<item\b/g) || []).length !== [...xml.matchAll(itemRegex)].length) {
      throw new Error(`RSSの${page}ページ目の記事XMLが不正です。`);
    }
    let match;
    let countOnPage = 0;

    while ((match = itemRegex.exec(xml)) !== null) {
      countOnPage++;
      const itemContent = match[1];
      const titleMatch = itemContent.match(/<title>([\s\S]*?)<\/title>/);
      const title = titleMatch ? titleMatch[1].replace(/<!\[CDATA\[(.*?)\]\]>/, '$1').trim() : '';
      const linkMatch = itemContent.match(/<link>([\s\S]*?)<\/link>/);
      const link = linkMatch ? linkMatch[1].trim() : '';
      const pubDateMatch = itemContent.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
      const pubDateStr = pubDateMatch ? pubDateMatch[1].trim() : '';
      const pubDate = new Date(pubDateStr);
      if (!title || !link || !Number.isFinite(pubDate.getTime())) {
        throw new Error(`RSSの${page}ページ目の記事にタイトル・リンク・有効な日付がありません。`);
      }

      const encodedMatch = itemContent.match(/<content:encoded><!\[CDATA\[([\s\S]*?)\]\]><\/content:encoded>/);
      const html = encodedMatch ? encodedMatch[1].trim() : '';
      const categories = [...itemContent.matchAll(/<category domain="[^"]*"><!\[CDATA\[(.*?)\]\]><\/category>/g)].map(m => m[1]);

      if (pubDate < stopDate) {
        keepFetching = false;
        break;
      }

      const blocks = cleanHtmlToParagraphs(html);
      if (blocks.length === 0) {
        throw new Error(`RSSの${page}ページ目の記事本文が空または不正です。`);
      }
      const mappedCat = mapCategory(categories, title);
      const slug = link.replace(/.*\/changelog\//, '').replace(/\/$/, '');

      const articleBlocks = blocks.map((b, idx) => {
        const id = `b_${idx}`;
        return {
          id,
          tag: b.tag,
          en: b.enHtml,
          enText: b.enText,
          ja: ''
        };
      });

      refreshedArticles.push({
        id: slug,
        title,
        titleJa: '',
        link,
        pubDate: pubDateStr,
        date: pubDate.toISOString().split('T')[0],
        yearMonth: pubDate.toISOString().substring(0, 7),
        categories,
        category: mappedCat,
        translated: false,
        blocks: articleBlocks
      });
    }

    if (countOnPage === 0) {
      if (page === 1) throw new Error("RSSフィードに記事がありません。");
      break;
    }
    page++;
  }

  const unique = [...new Map(refreshedArticles.map(article => [article.id, article])).values()];
  return validateArticles(unique);
}

export async function fetchAndSaveChangelog({
  dataDirectory = dataDir,
  dataPath: targetDataPath,
  legacyDataPath: targetLegacyDataPath,
  ...options
} = {}) {
  if (targetDataPath || targetLegacyDataPath) throw new Error('単一ファイル指定は廃止しました。月別形式へ移行し dataDirectory を指定してください。');
  // CLI does not use or change the reader's global preference.
  const store = new MonthlyStorage({
    settingsPath: null,
    defaultDirectory: dataDirectory
  });
  await store.init();
  store.assertReadable();
  const refreshed = await fetchChangelogArticles(options);
  store.mergeRefreshed(refreshed, mergeChangelogArticles);
  return store.state();
}

// Direct execution CLI support
if (process.argv[1] === __filename) {
  const args = process.argv.slice(2);
  if (args.length && (args[0] !== '--data-directory' || args.length !== 2)) {
    throw new Error('Usage: node scripts\\fetch-changelog.mjs [--data-directory <absolute-directory>]');
  }
  fetchAndSaveChangelog({ verbose: true, ...(args.length ? { dataDirectory: args[1] } : {}) }).catch(err => {
    console.error('Error fetching changelog:', err);
    process.exit(1);
  });
}
