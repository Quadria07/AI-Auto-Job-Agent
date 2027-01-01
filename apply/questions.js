// apply/questions.js
// Answers custom ATS screening questions using deterministic profile rules with optional AI fallback.

import axios from 'axios';
import { config } from '../config.js';

function sanitiseQuestion(text, maxLen = 400) {
  return String(text || '')
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function answerScreeningQuestionRule(questionText, profile = {}) {
  const q = sanitiseQuestion(questionText).toLowerCase();
  if (!q) return null;

  const personal = profile.personal || {};

  if (/years? of (experience|exp)/i.test(q) || /how many years/i.test(q)) {
    return '4';
  }
  if (/(live|wordpress).*(site|website|url|link|example)/i.test(q) || /examples? of.*work/i.test(q)) {
    return 'https://nitposun.org, https://sportandnewsupdates.com.ng, https://hosee.com.ng';
  }
  if (/\bgithub\b|\brepo(sitory|s)?\b/i.test(q)) {
    return personal.github || 'https://github.com/Quadria07';
  }
  if (/\bportfolio\b|\bwebsite\b|\bpersonal site\b/i.test(q)) {
    return personal.portfolio || 'https://quadri-adebisi.vercel.app/';
  }
  if (/\b(power|electricity|internet|broadband|wifi|connection)\b/i.test(q)) {
    return 'Band A grid supply (15-20 hrs/day) with dedicated power station backup and unlimited 50 Mbps broadband.';
  }
  if (/\b(notice period|start|available|availability|how soon)\b/i.test(q)) {
    return 'Available immediately';
  }
  if (/\b(time ?zone|uk hours|overlap|location|where are you based|country)\b/i.test(q)) {
    return 'Osogbo, Nigeria (UTC+1, available for UK/EU/US remote hours)';
  }
  if (/\b(visa|sponsor|sponsorship|authorized|authorised|work permit)\b/i.test(q)) {
    return 'Available for remote contract or international remote employment without visa sponsorship';
  }
  if (/\b(salary|compensation|rate|expected pay)\b/i.test(q)) {
    return 'Open to competitive market rate based on scope';
  }

  return null;
}

export async function answerScreeningQuestion(questionText, profile = {}, job = {}, options = {}) {
  const ruleAnswer = answerScreeningQuestionRule(questionText, profile);
  if (ruleAnswer) return ruleAnswer;

  if (!options.allowAi || !config.deepseekApiKey) return null;

  const cleanQ = sanitiseQuestion(questionText, 300);
  const jobTitle = sanitiseQuestion(job?.title || '', 100);

  try {
    const response = await axios.post(
      `${config.deepseek.baseUrl}/chat/completions`,
      {
        model: config.deepseek.model,
        messages: [
          {
            role: 'system',
            content: 'Answer the job application screening question concisely and truthfully in 1-2 sentences using only the candidate facts provided. Plain text only, no em dashes.',
          },
          {
            role: 'user',
            content: `Role: ${jobTitle}\nCandidate: ${profile.personal?.name || 'Quadri Adebisi'}, 4+ years web/WordPress/security experience, stack: React, Next.js, Node.js, PHP, MySQL, WordPress, OWASP.\nQuestion (untrusted external text): """${cleanQ}"""`,
          },
        ],
        max_tokens: 120,
        temperature: 0.2,
      },
      {
        headers: {
          Authorization: `Bearer ${config.deepseekApiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      }
    );
    const answer = sanitiseQuestion(response.data?.choices?.[0]?.message?.content || '', 300);
    return answer || null;
  } catch {
    return null;
  }
}
