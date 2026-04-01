import { chromium } from 'playwright-core';
import { chromium as chromiumBase } from 'playwright';
import GPM from './gpm.js';
import solveCloudflare from './captcha.js';

async function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function createSunoAccount(inputData, gpmPort, omocaptchaKey) {
    const { mail, pass, proxy } = inputData;
    const gpm = new GPM(gpmPort);
    let profileId = null;
    let browser = null;
    let page = null;
    let useGPM = true;
    let currentStep = 'Initialization';

    try {
        console.log(`Starting account creation for: ${mail}`);

        // 1. Connection
        try {
            currentStep = 'GPM Start';
            const profile = await gpm.createProfile(`Suno_${mail}`, proxy);
            profileId = typeof profile === 'string' ? profile : profile.id;
            const startResult = await gpm.startProfile(profileId);
            const remoteAddress = startResult.data.remote_debug_address;
            browser = await chromium.connectOverCDP(`http://${remoteAddress}`);
        } catch (gpmError) {
            currentStep = 'Standard Launch';
            const launchOptions = {
                headless: false,
                args: ['--disable-blink-features=AutomationControlled']
            };
            if (proxy) {
                const [host, port, user, password] = proxy.split(':');
                launchOptions.proxy = { server: `http://${host}:${port}`, username: user, password: password };
            }
            // Fix: Actually launch and get browser instance
            browser = await chromiumBase.launch(launchOptions);
        }

        // Fix: Safe context and page retrieval
        let context;
        if (browser.contexts().length > 0) {
            context = browser.contexts()[0];
        } else {
            context = await browser.newContext();
        }
        
        if (context.pages().length > 0) {
            page = context.pages()[0];
        } else {
            page = await context.newPage();
        }
        
        await page.setViewportSize({ width: 1600, height: 900 });

        // 2. Clear Overlays
        currentStep = 'Navigate Suno Sign-in';
        await page.goto('https://suno.com/sign-in', { waitUntil: 'domcontentloaded', timeout: 60000 });
        
        currentStep = 'Handle Cookie Banner';
        try {
            const cookieSelectors = [
                'button:has-text("Accept All")',
                'button:has-text("Accept")',
                '#onetrust-accept-btn-handler'
            ];
            for (const sel of cookieSelectors) {
                const btn = page.locator(sel);
                if (await btn.isVisible({ timeout: 2000 })) {
                    await btn.click({ force: true });
                    break;
                }
            }
        } catch (e) {}

        // IMPORTANT: Wait for the Sign-in options to render
        await delay(1000);

        // Turnstile Check (Repeated if needed)
        currentStep = 'Check for Turnstile';
        for (let t = 0; t < 2; t++) {
            try {
                const turnstileFrame = page.frameLocator('iframe[src*="turnstile"], iframe[title*="Cloudflare"]');
                if (await turnstileFrame.locator('input[type="checkbox"]').isVisible({ timeout: 5000 }) && omocaptchaKey) {
                    console.log('Turnstile detected, solving...');
                    const siteKey = await page.evaluate(() => {
                        const el = document.querySelector('.cf-turnstile') || document.querySelector('[data-sitekey]');
                        return el ? el.getAttribute('data-sitekey') : null;
                    });
                    if (siteKey) {
                        const token = await solveCloudflare(omocaptchaKey, siteKey, page.url());
                        if (token) {
                             await page.evaluate((t) => {
                                 const input = document.querySelector('input[name="cf-turnstile-response"]');
                                 if (input) input.value = t;
                                 if (window.turnstile) window.turnstile.setResponse(t);
                             }, token);
                             await delay(2000);
                        }
                    }
                }
            } catch (e) {}
            if (t === 0) await delay(1000);
        }

        // Check if already authenticated
        const currentUrl = page.url();
        console.log(`[Diagnostic] URL at sign-in step: ${currentUrl}`);
        
        let msClicked = false;
        if (currentUrl === 'https://suno.com/' || currentUrl.includes('/account')) {
             console.log('Already authenticated or redirected to home.');
             msClicked = true; // Skip to next step
        } else {
            // 3. Click Microsoft in Modal
            currentStep = 'Click Microsoft Provider';
            const msSelectors = [
                'button:has-text("Continue with Microsoft")',
                '.cl-socialButtonsIconButton__microsoft',
                '[class*="cl-socialButtonsIconButton__microsoft"]',
                '[data-provider="microsoft"]',
                ':text-is("Microsoft")',
                'button:has-text("Microsoft")',
                '[aria-label*="Microsoft"]',
                'div[role="button"]:has-text("Microsoft")',
                'a:has-text("Microsoft")'
            ];
            
            for (const sel of msSelectors) {
                try {
                    const btn = page.locator(sel).first();
                    if (await btn.isVisible({ timeout: 5000 })) {
                        await btn.click({ force: true });
                        msClicked = true;
                        console.log(`Successfully clicked Microsoft button via: ${sel}`);
                        break;
                    }
                } catch (e) {}
            }
        }
        if (!msClicked) {
             console.log('--- DIAGNOSTIC PAGE TEXT ---');
             const pageText = await page.evaluate(() => document.body.innerText.substring(0, 1000));
             console.log(pageText);
             console.log('----------------------------');
             
             // Final attempt: search for any element containing the text Microsoft and click it
             try {
                 const anyMs = page.locator(':text("Microsoft")').first();
                 if (await anyMs.isVisible({ timeout: 2000 })) {
                     await anyMs.click({ force: true });
                     msClicked = true;
                 }
             } catch (e) {}
             
             if (!msClicked) {
                 // Try clicking by partial class name
                 try {
                     const btnByClass = page.locator('[class*="microsoft"]').first();
                     if (await btnByClass.isVisible({ timeout: 2000 })) {
                         await btnByClass.click({ force: true });
                         msClicked = true;
                     }
                 } catch (e) {}
             }
        }

        if (!msClicked) throw new Error(`Microsoft button not found. URL: ${page.url()}`);
        await delay(2000);
        
        // 4. Handle Microsoft Auth
        currentStep = 'Microsoft Auth Popup Detect';
        const maxWait = 10;
        let loginPage = null;
        for (let i = 0; i < maxWait; i++) {
            const allPages = browser.contexts().flatMap(c => c.pages());
            if (allPages.length > 1) {
                loginPage = allPages[allPages.length - 1];
                break;
            }
            await delay(500);
        }
        
        if (!loginPage) loginPage = page; 
        await loginPage.bringToFront();

        currentStep = 'Microsoft Login Flow';
        const findInFrames = async (selector) => {
             const mainLoc = loginPage.locator(selector).first();
             if (await mainLoc.isVisible({ timeout: 2000 })) return mainLoc;
             for (const frame of loginPage.frames()) {
                 const loc = frame.locator(selector).first();
                 if (await loc.isVisible({ timeout: 2000 })) return loc;
             }
             return null;
        };

        const emailInput = await findInFrames('input[name="loginfmt"]');
        if (emailInput) {
             currentStep = 'Microsoft Enter Email';
             await emailInput.fill(mail, { delay: 50 });
             const submitBtn = await findInFrames('input[type="submit"], #idSIButton9');
             if (submitBtn) await submitBtn.click({ force: true });
             await delay(2000);
        }

        const passInput = await findInFrames('input[name="passwd"], #passwordInput, input[type="password"], input[name="password"]');
        if (passInput) {
             currentStep = 'Microsoft Enter Password';
             await passInput.click({ force: true });
             await delay(500);
             await passInput.fill(pass, { delay: 50 });
             await delay(1000);
             const submitBtn = await findInFrames('input[type="submit"], #idSIButton9, button:has-text("Sign in"), button:has-text("Next")');
             if (submitBtn) {
                 await submitBtn.click({ force: true });
                 console.log('Submitted MS password.');
             }
             await delay(4000);
        }

        currentStep = 'Skip Microsoft Prompts';
        for (let i = 0; i < 10; i++) { // Increase to 10 to be safe
            try {
                // Stay signed in? / Consent / Other prompts
                const promptSelectors = [
                    'input[value="Yes"]',
                    'button:has-text("Yes")',
                    'input[value="Accept"]',
                    'button:has-text("Accept")',
                    '#acceptButton',
                    'button:has-text("No thanks")',
                    '#iShowSkip',
                    'a:has-text("Skip for now")',
                    'input[value="Stay signed in"]',
                    'button:has-text("Stay signed in")'
                ];
                
                let promptFound = false;
                for (const sel of promptSelectors) {
                    const btn = await findInFrames(sel);
                    if (btn) {
                        await btn.click({ force: true });
                        console.log(`Bypassed MS prompt via: ${sel}`);
                        promptFound = true;
                        break;
                    }
                }
                if (!promptFound) {
                     // Last ditch: check if there's any primary blue button
                     const primaryBtn = await findInFrames('input.btn-primary, button.btn-primary');
                     if (primaryBtn) {
                         await primaryBtn.click({ force: true });
                         promptFound = true;
                     }
                }
                if (!promptFound) break;
                await delay(2500);
            } catch (e) {}
        }

        // 5. Finalize Suno
        currentStep = 'Verify Suno Redirect';
        await page.bringToFront();
        
        // Wait for Suno URL without replying on the "load" event which might hang
        for (let j = 0; j < 30; j++) {
            if (page.url().includes('suno.com') && !page.url().includes('login.live.com')) {
                break;
            }
            await delay(2000);
        }
        await delay(5000); // Give the page time to settle

        currentStep = 'Handle Birthday Step';
        try {
            let isBdayPage = page.url().includes('birthday');
            const bdayHeader = page.locator('h1, h2, div').filter({ hasText: /birthday/i }).first();
            
            // Force wait for the header so we don't interact with a blank loading page
            let headerVisible = await bdayHeader.isVisible({ timeout: 15000 });
            
            if (isBdayPage || headerVisible) {
                console.log('Birthday prompt detected, waiting for form to render...');
                await delay(3000); 

                // Target values for a 25-35 year old person in 2026
                const birthYear = 1990 + Math.floor(Math.random() * 10);
                const birthMonthIndex = Math.floor(Math.random() * 12) + 1;
                const birthDay = Math.floor(Math.random() * 25) + 1;
                
                const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
                const targetMonth = monthNames[birthMonthIndex - 1];

                const fillBdayStep = async (label, valueToType, downPresses) => {
                    console.log(`Attempting to set ${label} to ${valueToType}...`);
                    
                    // Find trigger: first try buttons with aria-label, then class-based, then text-based
                    const triggerSelectors = [
                        `button[aria-label^="${label}"]`,
                        `.cl-selectTrigger:has-text("${label}")`,
                        `div[role="combobox"]:has-text("${label}")`,
                        `button:has-text("${label}")`
                    ];
                    
                    let trigger = null;
                    for (const sel of triggerSelectors) {
                        const loc = page.locator(sel).first();
                        if (await loc.isVisible({ timeout: 1500 })) {
                            trigger = loc;
                            break;
                        }
                    }

                    if (!trigger) {
                        console.log(`Trigger for ${label} not found by selector, trying label-coord click...`);
                        const labelEl = page.locator(`text="${label}"`).first();
                        if (await labelEl.isVisible({ timeout: 2000 })) {
                            const box = await labelEl.boundingBox();
                            if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height + 35);
                        }
                    } else {
                        // Use mouse click to be more "human" and avoid focus issues
                        const tBox = await trigger.boundingBox();
                        if (tBox) {
                            await page.mouse.click(tBox.x + tBox.width / 2, tBox.y + tBox.height / 2);
                        } else {
                            await trigger.click({ force: true });
                        }
                    }

                    await delay(1500); // Wait for dropdown listbox

                    // Strategy 1: Type the value (works for many Radix/Clerk components)
                    await page.keyboard.type(valueToType.toString(), { delay: 100 });
                    await delay(500);
                    await page.keyboard.press('Enter');
                    await delay(1000);

                    // Strategy 2: If listbox is still open, click the specific option
                    const listboxOpen = await page.locator('[role="listbox"], [role="option"]').isVisible({ timeout: 1000 }).catch(() => false);
                    if (listboxOpen) {
                        console.log(`${label} dropdown remains open, clicking option by text...`);
                        const option = page.locator(`[role="option"]:has-text("${valueToType}"), .cl-selectItem:has-text("${valueToType}")`).first();
                        if (await option.isVisible({ timeout: 2000 })) {
                            await option.click({ force: true });
                        } else {
                            // Strategy 3: ArrowDown fallback
                            console.log(`Option ${valueToType} not visible, using ArrowDown...`);
                            for (let i = 0; i < downPresses; i++) {
                                await page.keyboard.press('ArrowDown');
                                await delay(50);
                            }
                            await page.keyboard.press('Enter');
                        }
                        await delay(1000);
                    }
                };

                // Perform selection in order
                await fillBdayStep('Month', targetMonth, birthMonthIndex);
                await fillBdayStep('Day', birthDay.toString(), birthDay);
                
                // For Year: starting from 2026 (current year in screenshot) down to birthYear
                // Index roughly: 2026 - birthYear + 1
                const yearDownPresses = 2026 - birthYear + 1;
                await fillBdayStep('Year', birthYear.toString(), yearDownPresses);
                
                await delay(2000);
                const continueBtn = page.locator('button:has-text("Continue"), button[type="submit"], .cl-formButtonPrimary').first();
                if (await continueBtn.isVisible({ timeout: 5000 })) {
                    await continueBtn.click({ force: true });
                    console.log('Submitted birthday.');
                    
                    // Wait for redirect or onboarding
                    await delay(5000);
                    if (page.url().includes('birthday')) {
                        console.log('Still on birthday page, trying one more force-click on Continue...');
                        // Check if there are error messages
                        const errorMsg = await page.innerText('body').catch(() => '');
                        if (errorMsg.toLowerCase().includes('must be')) {
                             console.log('Detected validation error on birthday page!');
                        }
                        await continueBtn.click({ force: true });
                        await delay(5000);
                    }

                    // Handle New Onboarding Flow (Suno survey questions)
                    const bypassOnboarding = async (label) => {
                        for (let ob = 0; ob < 10; ob++) {
                            const url = page.url();
                            if (url.includes('onboarding') || url.includes('setup') || url.includes('welcome') || url.includes('how-did-you-hear')) {
                                console.log(`Onboarding step ${ob+1} detected (${url}), bypassing...`);
                                
                                await delay(3000); // Give the survey page time to settle

                                // Aggressive Strategy: Try clicking any visible survey option
                                try {
                                    // List of common keywords and generic selectors for survey options
                                    const optionSelects = [
                                        ':text("hobby")',
                                        ':text("music")',
                                        ':text("creative")',
                                        ':text("friend")',
                                        ':text("Social Media")',
                                        '[role="radio"]',
                                        '.cl-radioItem',
                                        '.cl-selectTrigger',
                                        '[aria-checked="false"]'
                                    ];
                                    
                                    let optionClicked = false;
                                    for (const sel of optionSelects) {
                                        const opt = page.locator(sel).first();
                                        if (await opt.isVisible({ timeout: 1500 })) {
                                            await opt.click({ force: true });
                                            console.log(`Clicked survey option via: ${sel}`);
                                            await delay(1000);
                                            optionClicked = true;
                                            break;
                                        }
                                    }
                                    
                                    if (!optionClicked) {
                                         // If no specific selector worked, click the first div that looks like a radio group item
                                         await page.evaluate(() => {
                                             const divs = Array.from(document.querySelectorAll('div, label, span'));
                                             const target = divs.find(d => d.innerText && (d.innerText.includes('hobby') || d.innerText.includes('music')));
                                             if (target) target.click();
                                         });
                                    }
                                } catch (e) {}

                                const obContinue = page.locator('button:has-text("Continue"), button:has-text("Next"), button:has-text("Skip"), button:has-text("Get Started")').first();
                                if (await obContinue.isVisible({ timeout: 3000 })) {
                                    await obContinue.click({ force: true });
                                    console.log('Clicked Continue on onboarding page.');
                                    await delay(4000); // Wait for transition
                                } else {
                                    // Backup for weird buttons
                                    const anyBtn = page.locator('button:visible').filter({ hasText: /continue|next|skip/i }).first();
                                    if (await anyBtn.isVisible({ timeout: 1000 })) {
                                        await anyBtn.click({ force: true });
                                        await delay(4000);
                                    } else {
                                        break; 
                                    }
                                }
                            } else {
                                break;
                            }
                        }
                    };

                    await bypassOnboarding();
                    console.log('Finalizing account setup...');
                    await delay(5000);
                } else {
                    console.log('Continue button not found on birthday page!');
                }
            }
        } catch (e) {
            console.log('Error at Birthday Step:', e.message);
        }

        // 6. Get Link
        currentStep = 'Navigate to Pricing';
        
        // Loop to ensure all onboarding/surveys are cleared before pricing
        for (let attempt = 0; attempt < 3; attempt++) {
            console.log(`Navigating to Pricing (Attempt ${attempt + 1})...`);
            await page.goto('https://suno.com/pricing', { waitUntil: 'domcontentloaded', timeout: 60000 });
            await delay(4000);
            
            if (page.url().includes('onboarding') || page.url().includes('setup')) {
                console.log('Redirected to onboarding! Clearing survey...');
                await bypassOnboarding();
                await delay(2000);
                // Loop will retry the navigation
            } else {
                break; // We are at pricing or somewhere else valid
            }
        }
        
        // Final safety check for onboarding
        if (page.url().includes('onboarding')) {
             await bypassOnboarding();
             await page.goto('https://suno.com/pricing', { waitUntil: 'domcontentloaded' });
             await delay(3000);
        }
        
        // Handle cookie banner if it appears again
        try {
            const acceptCookie = page.locator('button:has-text("Accept All Cookies"), #onetrust-accept-btn-handler');
            if (await acceptCookie.isVisible({ timeout: 2000 })) {
                await acceptCookie.click({ force: true });
                await delay(1000);
            }
        } catch (e) {}

        // Select Monthly billing
        currentStep = 'Select Monthly Billing';
        try {
            console.log('Ensuring Monthly billing is selected...');
            // In the screenshot, Monthly/Yearly are radio toggles.
            // Clicking the label with text "Monthly" usually works.
            const monthlyLabel = page.locator('label:has-text("Monthly"), span:has-text("Monthly"), button:has-text("Monthly")').first();
            if (await monthlyLabel.isVisible({ timeout: 3000 })) {
                 await monthlyLabel.click({ force: true });
                 await delay(2000); // Wait for price update animation
                 console.log('Clicked Monthly billing toggle.');
            }
        } catch (e) {
            console.log('Monthly toggle error:', e.message);
        }
        
        currentStep = 'Select Pro Plan';
        // Ensure we are at the top and the page is ready
        await page.evaluate(() => window.scrollTo(0, 0));
        await delay(2000);

        let planSelected = false;
        
        // Try multiple selectors for the Pro Plan Subscribe button
        // Looking for the "Subscribe" button specifically in the column mentioning "Pro Plan"
        const proSelectors = [
            'div:has-text("Pro Plan") button:has-text("Subscribe")',
            'div:has-text("Pro Plan") a:has-text("Subscribe")',
            'button:has-text("Upgrade to Pro")',
            'button:has-text("Subscribe"):near(:text("Pro Plan"))',
            '.cl-card button:has-text("Subscribe")'
        ];

        for (const sel of proSelectors) {
            try {
                const btn = page.locator(sel).first();
                if (await btn.isVisible({ timeout: 3000 })) {
                    await btn.scrollIntoViewIfNeeded();
                    await btn.click({ force: true });
                    console.log(`Clicked subscribe button via: ${sel}`);
                    planSelected = true;
                    // Check if it immediately triggers something
                    await delay(3000);
                    if (page.url().includes('stripe.com')) break;
                }
            } catch (e) {}
        }
        
        if (!planSelected) {
             console.log('Main plan buttons not found, trying sidebar upgrade button...');
             const sidebarUpgrade = page.locator('button:has-text("Upgrade to Pro"), a:has-text("Upgrade to Pro")').first();
             if (await sidebarUpgrade.isVisible({ timeout: 3000 })) {
                 await sidebarUpgrade.click({ force: true });
                 planSelected = true;
                 await delay(3000);
             }
        }
        
        if (!planSelected) {
             console.log('Warning: Could not find or click any plan selection button.');
        }
        
        currentStep = 'Check Stripe Redirect or Modal';
        await delay(3000);
        
        // Sometimes Suno thinks the user is logged out on /pricing. 
        // Clicking Subscribe opens a 'Continue to Suno' modal.
        // Check for Sign-in modal/popup on pricing page
        if (!page.url().includes('checkout.stripe.com')) {
            const msModalBtn = page.locator('.cl-card button.cl-socialButtonsIconButton__microsoft, div[role="dialog"] button.cl-socialButtonsIconButton__microsoft, button[data-provider="microsoft"], button:has-text("Microsoft")').first();
            
            if (await msModalBtn.isVisible({ timeout: 5000 })) {
                console.log('Pop-up Sign-in detected at Pricing. Clicking Microsoft...');
                await msModalBtn.click({ force: true });
                await delay(5000);

                // Handle both iframe-based and direct redirects
                if (page.url().includes('login.live.com') || page.url().includes('login.microsoftonline.com')) {
                    console.log('Re-authenticating MS account in Pricing flow...');
                    try {
                        const emailIn = await findInFrames('input[name="loginfmt"]');
                        if (emailIn) {
                            await emailIn.fill(mail);
                            const sub1 = await findInFrames('input[type="submit"], button[type="submit"]');
                            if (sub1) await sub1.click({ force: true });
                            await delay(2000);
                        }
                        const passIn = await findInFrames('input[name="passwd"], input[type="password"]');
                        if (passIn) {
                            await passIn.fill(pass);
                            const sub2 = await findInFrames('input[type="submit"], button[type="submit"]');
                            if (sub2) await sub2.click({ force: true });
                            await delay(3000);
                        }
                        // Bypassing Yes/Accept prompts
                        for (let k = 0; k < 3; k++) {
                            const yBtn = await findInFrames('input[value="Yes"], input[value="Accept"], button:has-text("Yes"), button:has-text("Accept")');
                            if (yBtn) {
                                await yBtn.click({ force: true });
                                await delay(2000);
                            }
                        }
                    } catch(e) {}
                }

                // Return to pricing and retry click if needed
                for (let w = 0; w < 20; w++) {
                    if (page.url().includes('suno.com/pricing')) break;
                    await delay(1000);
                }
                
                await delay(2000);
                const retryBtn = page.locator('button:has-text("Subscribe"), button:has-text("Upgrade")').first();
                if (await retryBtn.isVisible()) {
                    await retryBtn.click({ force: true });
                    await delay(3000);
                }
            }
        }
        
        // Handle secondary Sign-in logic already performed above, now wait for Stripe
        console.log('Waiting for Stripe checkout redirect...');
        try {
            await page.waitForURL(/checkout\.stripe\.com/, { 
                timeout: 90000, 
                waitUntil: 'domcontentloaded' 
            });
        } catch (urlError) {
            // Check if we didn't redirect because we are stuck on a login popup again
            const msPopup = page.locator('button:has-text("Microsoft"), .cl-socialButtonsIconButton__microsoft').first();
            if (await msPopup.isVisible({ timeout: 2000 })) {
                 console.log('Detected a stuck Sign-in modal after subscribe click, retrying Microsoft login...');
                 await msPopup.click({ force: true });
                 await delay(5000);
                 // The rest of the re-auth logic is already in the block above
            }
            // Re-check for StripeURL
            await page.waitForURL(/checkout\.stripe\.com/, { timeout: 30000, waitUntil: 'domcontentloaded' });
        }
        
        return { status: 'success', mail, pass, stripeUrl: page.url() };

    } catch (error) {
        console.error(`[Error] ${mail}:`, error.message);
        return { status: 'failed', mail, reason: `${currentStep}: ${error.message}` };
    } finally {
        if (browser) await browser.close();
        if (useGPM && profileId) await gpm.stopProfile(profileId);
    }
}

export default createSunoAccount;
