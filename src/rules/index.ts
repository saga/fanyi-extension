import type { SiteRule, MatchedRule } from './types';
export type { SiteRule, MatchedRule } from './types';
import { githubRule } from './github-rules';
import { redditRule } from './reddit-rules';
import { hackernewsRule } from './hackernews-rules';
import { fortuneRule } from './fortune-rules';
import { youtubeRule } from './youtube-rules';
import { gartnerRule } from './gartner-rules';
import { stateOfDevsRule } from './stateofdevs-rules';
import { claudeRule } from './claude-rules';
import { nodeWeeklyRule } from './nodeweekly-rules';

const RULES: SiteRule[] = [
  githubRule,
  redditRule,
  hackernewsRule,
  fortuneRule,
  youtubeRule,
  gartnerRule,
  stateOfDevsRule,
  claudeRule,
  nodeWeeklyRule,
];

export function matchSiteRule(url: string): MatchedRule | null {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }

  const pathname = new URL(url).pathname;
  for (const rule of RULES) {
    if (!hostMatches(host, rule.hostPattern)) continue;
    if (rule.pathPattern) {
      try {
        if (!new RegExp(rule.pathPattern).test(pathname)) continue;
      } catch {
        continue;
      }
    }
    return { siteRule: rule, matchedPattern: rule.hostPattern };
  }

  return null;
}

function hostMatches(host: string, pattern: string): boolean {
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2);
    return host === suffix || host.endsWith('.' + suffix);
  }
  return host === pattern;
}

export function buildSitePrompt(rule: SiteRule): string {
  const parts: string[] = [];

  if (rule.documentTerms && rule.documentTerms.length > 0) {
    parts.push(
      `"document_terms":${JSON.stringify(rule.documentTerms, null, 2)}`
    );
  }

  if (rule.promptInstructions) {
    parts.push(rule.promptInstructions);
  }

  return parts.join('\n');
}
