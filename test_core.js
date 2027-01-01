import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCvHtml } from './apply/email.js';
import { scoreJobMatch } from './ai/scorer.js';
import { canAutoApplyJob } from './apply/engine.js';
import { selectCvProfile } from './ai/cv-tailor.js';
import { answerScreeningQuestionRule } from './apply/questions.js';
import { getFollowUpDueApplications } from './data/store.js';

test('buildCvHtml escapes HTML and formats SELECTED PROJECTS headings', () => {
  const cv = [
    'QUADRI ADEBISI',
    'Full-Stack Developer | Remote',
    'SELECTED PROJECTS',
    'Kennixcare Healthcare Platform',
    '- Built <script>alert(1)</script> portal',
  ].join('\n');

  const html = buildCvHtml(cv);
  assert.ok(html.includes('<div class="section-heading">SELECTED PROJECTS</div>'));
  assert.ok(html.includes('<div class="role-line">Kennixcare Healthcare Platform</div>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
});

test('scoreJobMatch filters out spam, non-tech, and ineligible on-site roles', async () => {
  const spamRes = await scoreJobMatch({
    title: 'Expression of Interest - Web Developer',
    location: 'Remote',
    description: 'Generic talent pool',
  });
  assert.equal(spamRes.score, 0);

  const nonDevRes = await scoreJobMatch({
    title: 'Senior Accountant',
    location: 'Remote',
    description: 'Accounting role',
  });
  assert.equal(nonDevRes.score, 0);

  const onsiteRes = await scoreJobMatch({
    title: 'Full-Stack Web Developer',
    location: 'London, UK',
    description: 'Must work on-site in London office',
  });
  assert.equal(onsiteRes.score, 0);
});

test('canAutoApplyJob handles email, ATS, and blocked Himalayas URLs', () => {
  assert.equal(canAutoApplyJob({ applyUrl: 'mailto:jobs@example.com' }), true);
  assert.equal(canAutoApplyJob({ applyUrl: 'https://boards.greenhouse.io/acme/jobs/1' }), true);
  assert.equal(canAutoApplyJob({ applyUrl: 'https://himalayas.app/jobs/123' }), false);
});

test('selectCvProfile matches wordpress, security, and fullstack roles', () => {
  assert.equal(selectCvProfile({ title: 'Senior WordPress Developer (PHP / MySQL)' }).key, 'wordpress');
  assert.equal(selectCvProfile({ title: 'Application Security Engineer', tags: ['OWASP'] }).key, 'security');
  assert.equal(selectCvProfile({ title: 'Full-Stack React & Node.js Engineer' }).key, 'fullstack');
});

test('answerScreeningQuestionRule answers common ATS screening questions', () => {
  const profile = { personal: { github: 'https://github.com/Quadria07', portfolio: 'https://quadri-adebisi.vercel.app/' } };
  assert.equal(answerScreeningQuestionRule('How many years of PHP experience do you have?', profile), '4');
  assert.equal(answerScreeningQuestionRule('Please share 2 live WordPress websites', profile).includes('https://nitposun.org'), true);
  assert.equal(answerScreeningQuestionRule('What is your notice period?', profile), 'Available immediately');
});

test('getFollowUpDueApplications returns only 7-day-old applications', () => {
  const now = Date.UTC(2027, 0, 10, 12, 0, 0);
  const due = new Date(now - 7 * 24 * 60 * 60 * 1000 - 1000).toISOString();
  const tooNew = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
  const tooOld = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();

  const res = getFollowUpDueApplications([
    { title: 'Due Role', appliedAt: due },
    { title: 'New Role', appliedAt: tooNew },
    { title: 'Old Role', appliedAt: tooOld },
  ], 7, now);

  assert.equal(res.length, 1);
  assert.equal(res[0].title, 'Due Role');
});

