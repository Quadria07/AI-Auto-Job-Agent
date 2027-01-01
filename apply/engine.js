// apply/engine.js
// Apply engine — routes each job to the correct application method.
// Security: validates URL format before Puppeteer navigates to it.

import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { updateJob, recordApplication, getTodayApplyCount, readApplied } from '../data/store.js';
import { tailorCV } from '../ai/cv-tailor.js';
import { generateCoverLetter } from '../ai/cover-letter.js';
import { sendEmailApplication, generateCvPdf } from './email.js';
import { config } from '../config.js';

puppeteer.use(StealthPlugin());
import chalk from 'chalk';
import path from 'path';
import { readFileSync } from 'fs';
import { ensureApplicationsDir } from '../data/store.js';
import { fileURLToPath } from 'url';
import {
  getApplicationAdapter,
  getFieldSelectors,
  getUploadSelectors,
  isConfirmationText,
  isConfirmationUrl,
} from './adapters.js';
import { answerScreeningQuestion } from './questions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let _profile = null;
function getProfile() {
  if (!_profile) _profile = JSON.parse(readFileSync(path.join(__dirname, '..', 'profile.json'), 'utf8'));
  return _profile;
}

// ATS platforms that support guest form filling
const DIRECT_APPLY_PATTERNS = [
  'greenhouse.io',
  'lever.co',
  'workable.com',
  'ashbyhq.com',
  'jobs.wordpress.net',
  'breezy.hr',
  'recruitee.com',
  'teamtailor.com',
];

function isEmailApplyUrl(url = '') {
  return url.startsWith('mailto:') || (url.includes('@') && !url.startsWith('http'));
}

export function canAutoApplyJob(job) {
  const url = (job.applyUrl || '').toLowerCase().trim();
  const method = (job.applyMethod || '').toLowerCase();
  const source = (job.source || '').toLowerCase();

  // 1. Email application — always directly appliable
  if (isEmailApplyUrl(url) || method === 'email') return true;

  // 2. Trust the scraper's applyMethod if it says webForm
  //    (WordPress Jobs scraper sets this only when it finds a real external URL)
  if (method === 'webform' || method === 'web_form') return true;

  // 3. Known ATS platforms that accept direct form submissions
  const DIRECT_ATS = [
    'greenhouse.io', 'lever.co', 'workable.com', 'ashbyhq.com',
    'breezy.hr', 'recruitee.com', 'teamtailor.com', 'smartrecruiters.com',
    'bamboohr.com', 'jobs.wordpress.net', 'jobvite.com', 'icims.com',
    'myworkdayjobs.com', 'taleo.net', 'successfactors.com',
  ];
  if (DIRECT_ATS.some(pat => url.includes(pat))) return true;

  // 4. Exclude Cloudflare-guarded Himalayas internal aggregator URLs
  if (url.includes('himalayas.app/companies/') || url.includes('himalayas.app/jobs/')) {
    return false;
  }

  // 5. Platform-specific apply URLs
  const TRUSTED_PLATFORMS = [
    'remoteok', 'remotive', 'jobicy', 'weworkremotely',
    'we work remotely', 'wordpress jobs',
  ];
  if (TRUSTED_PLATFORMS.some(p => source.includes(p))) {
    return true;
  }

  // 5. Any valid HTTP URL is worth attempting — Puppeteer can try to find an apply form
  if (url.startsWith('http://') || url.startsWith('https://')) return true;

  return false;
}


function extractEmail(url = '') {
  return url.replace('mailto:', '').split('?')[0].trim();
}

// Security: only allow http/https URLs before navigating with Puppeteer
function isValidHttpUrl(url = '') {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function checkDailyLimit(method) {
  const limits = config.maxApplicationsPerDay;
  const limit = method === 'email' ? limits.email : limits.webForm;
  const count = await getTodayApplyCount(method);
  if (count >= limit) {
    console.log(chalk.yellow(`  Daily ${method} limit reached (${count}/${limit}). Skipping.`));
    return false;
  }
  return true;
}

export async function applyToJob(job, ignoreLimits = false) {
  console.log(chalk.blue(`\nApplying to: ${job.title} @ ${job.company}`));

  // Check if already applied to this job (by ID, apply URL, or title + company)
  const appliedRecords = await readApplied();
  const alreadyApplied = appliedRecords.some(a =>
    (a.jobId && a.jobId === job.id) ||
    (a.applyUrl && job.applyUrl && a.applyUrl === job.applyUrl) ||
    (a.title && a.title === job.title && a.company === job.company)
  );

  if (alreadyApplied) {
    console.log(chalk.yellow(`  Already applied to ${job.title} @ ${job.company}. Skipping.`));
    await updateJob(job.id, { status: 'already_applied', applied: true });
    return false;
  }

  const applyUrl = job.applyUrl || '';
  const method = job.applyMethod || (isEmailApplyUrl(applyUrl) ? 'email' : 'webForm');

  if (!ignoreLimits) {
    const withinLimit = await checkDailyLimit(method);
    if (!withinLimit) {
      await updateJob(job.id, { status: 'skipped_daily_limit' });
      return false;
    }
  }

  try {
    let applied = false;
    let applicationStatus = 'skipped_no_auto_apply';
    let finalCvPath = '';
    let finalCoverLetterPath = '';
    
    if (method === 'email') {
      const emailAddress = extractEmail(applyUrl);
      console.log(chalk.gray(`  Preparing materials for email application...`));
      const mats = await prepareApplicationMaterials(job);
      finalCvPath = mats.cv.path;
      finalCoverLetterPath = mats.coverLetter?.path || '';
      
      console.log(chalk.gray(`  Sending email to ${emailAddress}...`));
      applied = await sendEmailApplication(job, mats.cv.text, mats.coverLetter?.text || '', emailAddress, mats.pdfPath);
    } else if (!isValidHttpUrl(applyUrl)) {
      console.log(chalk.yellow(`  No valid apply URL. Skipping CV prep.`));
    } else {
      console.log(chalk.gray('  Checking web form...'));
      const result = await attemptAutoApply(job);
      applied = result.applied;
      applicationStatus = result.status || applicationStatus;
      finalCvPath = result.cvPath || '';
      finalCoverLetterPath = result.coverLetterPath || '';
    }

    // Only record and count towards rate limits if the application actually succeeded
    if (applied) {
      await recordApplication(
        { ...job, autoApplied: true },
        finalCvPath,
        finalCoverLetterPath,
        method
      );
    }

    await updateJob(job.id, {
      status: applied ? 'applied' : applicationStatus,
      applyMethod: method,
      applied,
      appliedAt: applied ? new Date().toISOString() : null,
      cvTailored: !!finalCvPath,
      pdfGenerated: !!finalCvPath,
      coverLetterGenerated: !!finalCoverLetterPath,
    });

    console.log(applied
      ? chalk.green(`  Applied (${method}) successfully.`)
      : chalk.yellow(`  Not auto-applied. Files saved (if generated).`)
    );

    return applied;
  } catch (err) {
    console.error(chalk.red(`  Apply failed: ${err.message}`));
    await updateJob(job.id, { status: 'apply_failed', error: err.message });
    return false;
  }
}

async function prepareApplicationMaterials(job) {
  console.log(chalk.gray('  Tailoring CV...'));
  const cv = await tailorCV(job);
  if (!cv) throw new Error('CV tailoring failed');

  console.log(chalk.gray('  Writing cover letter...'));
  const coverLetter = await generateCoverLetter(job, cv.text);

  console.log(chalk.gray('  Generating PDF...'));
  const safeId = job.id.replace(/[^a-z0-9-]/gi, '-').slice(0, 50);
  const safeTitle = (job.title || 'Web_Developer').replace(/[^a-z0-9]/gi, '_').replace(/_+/g, '_').slice(0, 30);
  const appDir = await ensureApplicationsDir(safeId);
  const pdfPath = path.join(appDir, `Quadri_Adebisi_${safeTitle}_CV.pdf`);
  await generateCvPdf(cv.text, pdfPath);

  return { cv, coverLetter, pdfPath, appDir };
}

async function attemptAutoApply(job) {
  let browser = null;
  const result = { applied: false, status: 'skipped_no_auto_apply', cvPath: '', coverLetterPath: '', adapter: 'generic' };
  
  try {
    const safeId = job.id.replace(/[^a-z0-9-]/gi, '-').slice(0, 50);
    const appDir = await ensureApplicationsDir(safeId);
    
    const launchOpts = {
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
    };
    if (process.env.PUPPETEER_EXECUTABLE_PATH) {
      launchOpts.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
    }

    browser = await puppeteer.launch(launchOpts);
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36');

    try {
      await page.goto(job.applyUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    } catch (navErr) {
      console.warn(`[AutoApply] Navigation warning:`, navErr.message);
    }

    const landedUrl = page.url();
    let adapter = getApplicationAdapter(landedUrl || job.applyUrl);
    result.adapter = adapter.id;
    console.log(chalk.gray(`  Landed on: ${landedUrl}`));
    await page.screenshot({ path: path.join(appDir, 'apply-before.png') }).catch(() => {});

    // Ignore platform system/support emails
    const IGNORED_DOMAINS = ['wordpress.net', 'wordpress.org', 'remotive.com', 'jobicy.com', 'himalayas.app', 'weworkremotely.com', 'remoteok.com', 'example.com', 'sentry.io', 'schema.org'];
    const isPlatformEmail = (email) => IGNORED_DOMAINS.some(domain => email.toLowerCase().includes(domain));

    // Step 1: Universal Email Check
    const mailtoLinks = await page.$$eval('a[href^="mailto:"]', links => links.map(l => l.href)).catch(() => []);
    for (const href of mailtoLinks) {
      const emailAddr = extractEmail(href);
      if (emailAddr && !isPlatformEmail(emailAddr)) {
        console.log(chalk.cyan(`  Found employer mailto link: ${emailAddr}`));
        const mats = await prepareApplicationMaterials(job);
        result.cvPath = mats.cv.path;
        result.coverLetterPath = mats.coverLetter?.path || '';
        result.applied = await sendEmailApplication(job, mats.cv.text, mats.coverLetter?.text || '', emailAddr, mats.pdfPath);
        return result;
      }
    }

    const bodyText = await page.evaluate(() => document.body.innerText).catch(() => '');
    const emailMatch = bodyText.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g);
    if (emailMatch) {
      const validEmails = emailMatch.filter(e => !isPlatformEmail(e));
      if (validEmails.length > 0) {
        const emailAddr = validEmails[0];
        console.log(chalk.cyan(`  Found employer email in page text: ${emailAddr}`));
        const mats = await prepareApplicationMaterials(job);
        result.cvPath = mats.cv.path;
        result.coverLetterPath = mats.coverLetter?.path || '';
        result.applied = await sendEmailApplication(job, mats.cv.text, mats.coverLetter?.text || '', emailAddr, mats.pdfPath);
        return result;
      }
    }

    // Step 2: Platform-Specific Outbound Apply Buttons
    let targetApplyUrl = null;

    // RemoteOK Special Handling: Click apply button directly or extract data-url
    if (landedUrl.includes('remoteok.com')) {
      try {
        const btn = await page.$('a.prevent_default, a[data-url], a[href*="/l/"]');
        if (btn) {
          const rawUrl = await page.evaluate(el => el.getAttribute('data-url') || el.getAttribute('data-href') || el.getAttribute('href'), btn);
          if (rawUrl) {
            targetApplyUrl = rawUrl.startsWith('/') ? 'https://remoteok.com' + rawUrl : rawUrl;
          }
        }
      } catch { }
    }

    // WordPress Jobs Special Handling: Extract outbound apply links from post body
    if (!targetApplyUrl && landedUrl.includes('jobs.wordpress.net')) {
      targetApplyUrl = await page.evaluate(() => {
        const links = Array.from(document.querySelectorAll('.entry-content a[href], .job-description a[href]'));
        const external = links.find(a =>
          a.href.startsWith('http') &&
          !a.href.includes('jobs.wordpress.net') &&
          !a.href.includes('wordpress.org') &&
          !a.href.includes('profiles.wordpress')
        );
        return external ? external.href : null;
      }).catch(() => null);
    }

    const SPAM_AD_DOMAINS = [
      'cvhack.com', 'google.com', 'facebook.com', 'twitter.com', 'x.com',
      'instagram.com', 't.me', 'telegram.me', 'whatsapp.com', 'bit.ly',
      'tinyurl.com', 'amazon.com', 'youtube.com'
    ];

    if (targetApplyUrl && SPAM_AD_DOMAINS.some(domain => targetApplyUrl.toLowerCase().includes(domain))) {
      targetApplyUrl = null;
    }

    if (!targetApplyUrl) {
      const APPLY_LINK_SELECTORS = [
        'a[href*="greenhouse.io"]',
        'a[href*="lever.co"]',
        'a[href*="workable.com"]',
        'a[href*="ashbyhq.com"]',
        'a[href*="breezy.hr"]',
        '#job-apply-button',
        'a.remotive-apply-button',
        'a.job-apply-btn',
        'a.apply-button',
        'a[href*="/l/"]',
        'a[href*="apply" i]',
        'a[data-button-text*="Apply" i]',
        'a[title*="Apply" i]',
        '.application-btn a',
        '#apply-button',
        '.entry-apply a',
        'a.button[href*="http"]',
        '.job-description a[href*="http"]',
        '.entry-content a[href*="http"]'
      ];

      for (const sel of APPLY_LINK_SELECTORS) {
        try {
          const applyLink = await page.$eval(sel, el => el.href || el.getAttribute('href') || '');
          if (applyLink && applyLink.startsWith('http') && applyLink !== landedUrl && !applyLink.includes('javascript:')) {
            if (!SPAM_AD_DOMAINS.some(d => applyLink.toLowerCase().includes(d))) {
              targetApplyUrl = applyLink;
              break;
            }
          }
        } catch { }
      }
    }

    if (targetApplyUrl) {
      console.log(chalk.gray(`  Following apply link: ${targetApplyUrl}`));
      try {
        await page.goto(targetApplyUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        console.log(chalk.gray(`  Navigated to ATS: ${page.url()}`));
      } catch (err) {
        console.warn(`[AutoApply] Outbound navigation warning:`, err.message);
      }
      adapter = getApplicationAdapter(page.url());
      result.adapter = adapter.id;
    }

    // Step 3: Check mailto again on destination page
    const mailtoAfter = await page.$$eval('a[href^="mailto:"]', links => links.map(l => l.href)).catch(() => []);
    for (const href of mailtoAfter) {
      const emailAddr = extractEmail(href);
      if (emailAddr && !isPlatformEmail(emailAddr)) {
        console.log(chalk.cyan(`  Found employer mailto on landing page: ${emailAddr}`));
        const mats = await prepareApplicationMaterials(job);
        result.cvPath = mats.cv.path;
        result.coverLetterPath = mats.coverLetter?.path || '';
        result.applied = await sendEmailApplication(job, mats.cv.text, mats.coverLetter?.text || '', emailAddr, mats.pdfPath);
        return result;
      }
    }

    // Step 4: Detect and fill web form on target page (Greenhouse, Lever, Workable, Ashby, etc.)
    const hasForm = await hasFillableForm(page);
    if (!hasForm) {
      console.log(chalk.yellow(`  No fillable form found at: ${page.url()} — skipping CV prep.`));
      return result;
    }

    const mats = await prepareApplicationMaterials(job);
    result.cvPath = mats.cv.path;
    result.coverLetterPath = mats.coverLetter?.path || '';

    const filled = await fillApplicationForm(page, mats.cv.text, mats.coverLetter?.text || '', adapter);
    await fillCustomQuestions(page, job);
    await uploadPdfToForm(page, mats.pdfPath, adapter);

    if (filled) {
      console.log(chalk.green(`  Form filled successfully on: ${page.url()}`));
      await page.screenshot({ path: path.join(appDir, 'apply-filled.png') });
    } else {
      console.log(chalk.yellow(`  Failed to fill form at: ${page.url()} — manual apply required.`));
      await page.screenshot({ path: path.join(appDir, 'apply-failed.png') });
    }

    if (!filled) {
      result.status = 'manual_apply_required';
      return result;
    }

    const submission = await submitApplicationForm(page, adapter);
    result.applied = submission.verified;
    result.status = submission.verified ? 'applied' : 'form_filled_unverified';
    if (submission.verified) {
      await page.screenshot({ path: path.join(appDir, 'apply-confirmed.png') }).catch(() => {});
      console.log(chalk.green(`  Submission verified (${submission.evidence})`));
    } else {
      await page.screenshot({ path: path.join(appDir, 'apply-unverified.png') }).catch(() => {});
      console.log(chalk.yellow(`  Form was filled, but submission was not verified: ${submission.reason}`));
    }
    return result;
  } catch (err) {
    console.error('[AutoApply] Form fill failed:', err.message);
    return result;
  } finally {
    if (browser) await browser.close();
  }
}

async function hasFillableForm(page) {
  // Wait up to 5s for dynamic React ATS components to hydrate (Ashby / Greenhouse / Lever / Workable)
  await page.waitForSelector('input, textarea, form, button', { timeout: 5000 }).catch(() => {});

  // On pages like Ashby/Lever, try clicking an "Apply for this job" button to expand form if hidden
  try {
    const applyButtons = await page.$$('a, button');
    for (const btn of applyButtons) {
      const text = await page.evaluate(el => el.innerText || '', btn);
      if (/apply for this job|apply now|start application/i.test(text) && text.length < 30) {
        await btn.click().catch(() => {});
        await new Promise(r => setTimeout(r, 1500));
        break;
      }
    }
  } catch {}

  const allSelectors = [
    'input[name*="name" i]', 'input[id*="name" i]', 'input[placeholder*="name" i]',
    'input[name="your-name"]', 'input[type="email"]', 'input[name*="email" i]',
    'input[name="your-email"]', 'input[type="file"]', 'textarea', 'form input'
  ];
  for (const sel of allSelectors) {
    try {
      if (await page.$(sel)) return true;
    } catch {}
  }
  return false;
}

async function uploadPdfToForm(page, pdfPath, adapter) {
  const selectors = getUploadSelectors(adapter);
  for (const selector of selectors) {
    try {
      const el = await page.$(selector);
      if (el) {
        await el.uploadFile(pdfPath);
        console.log(chalk.green('  PDF uploaded to form.'));
        return true;
      }
    } catch { }
  }
  return false;
}

async function fillApplicationForm(page, cvText, coverLetterText, adapter) {
  const profile = getProfile();
  const nameParts = (profile.personal.name || 'Applicant').split(' ');
  const firstName = nameParts[0] || '';
  const lastName = nameParts.slice(1).join(' ') || '';

  const fields = [
    { field: 'firstName', value: firstName },
    { field: 'lastName', value: lastName },
    { field: 'name', value: profile.personal.name },
    { field: 'email', value: profile.personal.email },
    { field: 'phone', value: profile.personal.phone || '' },
    { field: 'portfolio', value: profile.personal.portfolio },
    { field: 'linkedin', value: profile.personal.linkedin || '' },
    { field: 'github', value: profile.personal.github },
    { field: 'coverLetter', value: coverLetterText },
  ];

  let filled = 0;
  let splitNameFilled = false;
  for (const field of fields) {
    if (!field.value) continue;
    // Avoid overwriting first_name with full name via generic input[name*="name" i]
    if (field.field === 'name' && splitNameFilled) continue;
    for (const selector of getFieldSelectors(adapter, field.field)) {
      try {
        const el = await page.$(selector);
        if (el) {
          await el.click({ clickCount: 3 });
          await el.type(field.value, { delay: 20 });
          filled++;
          if (field.field === 'firstName' || field.field === 'lastName') {
            splitNameFilled = true;
          }
          break;
        }
      } catch { }
    }
  }

  return filled > 0;
}

async function fillCustomQuestions(page, job) {
  const profile = getProfile();
  const candidates = await page.$$('input[type="text"], input[type="url"], input[type="number"], textarea');
  let answered = 0;

  for (const el of candidates) {
    if (answered >= 10) break;
    try {
      const meta = await page.evaluate(node => {
        if (!node || node.disabled || node.readOnly) return null;
        if ((node.value || '').trim().length > 0) return null;
        const rect = node.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return null;

        let labelText = '';
        if (node.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(node.id)}"]`);
          if (lbl) labelText = lbl.innerText || '';
        }
        if (!labelText) {
          const parentLabel = node.closest('label');
          if (parentLabel) labelText = parentLabel.innerText || '';
        }
        if (!labelText && node.parentElement) {
          labelText = node.parentElement.innerText || '';
        }
        return {
          question: `${labelText} ${node.placeholder || ''} ${node.name || ''}`.trim(),
          type: node.type || 'text',
        };
      }, el);

      if (!meta || !meta.question) continue;
      const answer = await answerScreeningQuestion(meta.question, profile, job, { allowAi: true });
      if (!answer) continue;

      const valueToType = meta.type === 'number'
        ? (answer.match(/\d+/)?.[0] || '')
        : answer;
      if (!valueToType) continue;

      await el.click({ clickCount: 3 });
      await el.type(valueToType, { delay: 15 });
      answered++;
    } catch { }
  }
  return answered;
}

async function submitApplicationForm(page, adapter) {
  const submitButton = await findSubmitButton(page, adapter);
  if (!submitButton) {
    return { verified: false, reason: 'No supported submit button found' };
  }

  const previousUrl = page.url();
  const navigation = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null);
  try {
    await submitButton.click();
    await navigation;
    await new Promise(resolve => setTimeout(resolve, 1200));
  } catch (err) {
    return { verified: false, reason: `Submit click failed: ${err.message}` };
  }

  const currentUrl = page.url();
  const bodyText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
  const selectorMatch = await (async () => {
    for (const selector of adapter.confirmationSelectors || []) {
      if (await page.$(selector).catch(() => null)) return true;
    }
    return false;
  })();

  if (selectorMatch) return { verified: true, evidence: 'confirmation selector' };
  if (isConfirmationText(bodyText, adapter)) return { verified: true, evidence: 'confirmation text' };
  if (currentUrl !== previousUrl && isConfirmationUrl(currentUrl)) {
    return { verified: true, evidence: 'confirmation URL' };
  }

  return { verified: false, reason: 'No confirmation text, element, or confirmation URL detected' };
}

async function findSubmitButton(page, adapter) {
  for (const selector of adapter.submitSelectors || []) {
    const element = await page.$(selector).catch(() => null);
    if (element) return element;
  }

  const buttons = await page.$$('button, input[type="submit"]');
  for (const button of buttons) {
    const label = await page.evaluate(element => element.innerText || element.value || '', button).catch(() => '');
    if ((adapter.submitText || []).some(pattern => pattern.test(label.trim()))) return button;
  }

  return null;
}
