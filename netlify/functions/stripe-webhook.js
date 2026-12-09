const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const FROM_EMAIL = process.env.FROM_EMAIL || 'Mózes from Hungarian With Moses <hello@hungarianwithmoses.com>';
const REPLY_TO = 'info@hungariannaturalization.com';
const SITE_URL = 'https://hungarianwithmoses.com';

async function sendPaymentEmail(toEmail, plan, loginLink, isNewAccount) {
  if (!RESEND_API_KEY || !toEmail) return false;

  const planLabel = plan === 'lifetime' ? 'Lifetime Access' : 'Monthly Subscription';

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px; background: #97c47c; color: #ffffff;">
      <h1 style="font-size: 22px; margin: 0 0 16px;">You're in! 🎉</h1>
      <p style="font-size: 15px; line-height: 1.6;">
        Thanks for getting <strong>${planLabel}</strong> to Learn Hungarian. Your course is unlocked and ready whenever you are.
      </p>
      ${isNewAccount ? `<p style="font-size: 15px; line-height: 1.6;">We've created your account with this email. Tap the button to open your course and choose a password.</p>` : ''}
      <p style="margin: 28px 0;">
        <a href="${loginLink || SITE_URL}" style="background:#ffffff;color:#33502a;padding:12px 22px;border-radius:4px;text-decoration:none;font-weight:bold;display:inline-block;">
          ${isNewAccount ? 'Open my course →' : 'Start learning →'}
        </a>
      </p>
      ${loginLink ? `<p style="font-size: 13px; line-height: 1.6; color: #eaf5e2;">This button works once and expires after a while. If it has expired, go to <a href="${SITE_URL}" style="color:#ffffff;">hungarianwithmoses.com</a>, tap <strong>Log in</strong>, then <strong>Forgot password?</strong>, and enter this email.</p>` : ''}
      <p style="font-size: 13px; line-height: 1.6; color: #eaf5e2;">
        If you have any questions, just reply to this email.<br>
        — Moses
      </p>
    </div>
  `;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: FROM_EMAIL,
        to: toEmail,
        reply_to: REPLY_TO,
        subject: "You're in — Learn Hungarian is unlocked!",
        html
      })
    });
    if (!res.ok) {
      console.error('Resend refused the email:', res.status, await res.text());
      return false;
    }
    return true;
  } catch (err) {
    console.error('Failed to send payment confirmation email:', err);
    return false;
  }
}

// For buyers who paid without being logged in (e.g. from the Black Friday page):
// find their account by email, or create one, and get a one-time login link.
async function getOrCreateUserByEmail(email) {
  const options = { redirectTo: SITE_URL };
  const invite = await supabase.auth.admin.generateLink({ type: 'invite', email, options });
  if (!invite.error) {
    return { userId: invite.data.user.id, link: invite.data.properties.action_link, isNew: true };
  }
  // Invite fails when the email already has an account: log them in instead.
  const magic = await supabase.auth.admin.generateLink({ type: 'magiclink', email, options });
  if (magic.error) throw magic.error;
  return { userId: magic.data.user.id, link: magic.data.properties.action_link, isNew: false };
}

exports.handler = async (event) => {
  const sig = event.headers['stripe-signature'];
  let stripeEvent;

  try {
    stripeEvent = stripe.webhooks.constructEvent(
      event.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return { statusCode: 400, body: `Webhook Error: ${err.message}` };
  }

  try {
    if (stripeEvent.type === 'checkout.session.completed') {
      const session = stripeEvent.data.object;

      // Only video course purchases unlock the course. Every other payment on this
      // Stripe account (private lessons, mock interviews, consultations, books...)
      // must be ignored here.
      const COURSE_PAYMENT_LINKS = [
        'plink_1TqC6LCRmNRvcFJPkVuoha3M', // video course, lifetime
        'plink_1TqCA3CRmNRvcFJP5aSC2yk0'  // video course, monthly
      ];
      if (!COURSE_PAYMENT_LINKS.includes(session.payment_link)) {
        console.log('Not a video course purchase, ignored:', session.id, session.payment_link);
        return { statusCode: 200, body: 'Not a course purchase, ignored.' };
      }

      const email = session.customer_details?.email || session.customer_email;
      let userId = session.client_reference_id;
      let loginLink = null;
      let isNewAccount = false;

      if (!userId) {
        if (!email) {
          console.error('Checkout session has neither a user id nor an email; cannot unlock.', session.id);
          return { statusCode: 200, body: 'No user id or email, ignored.' };
        }
        const found = await getOrCreateUserByEmail(email.toLowerCase());
        userId = found.userId;
        loginLink = found.link;
        isNewAccount = found.isNew;
      }

      const plan = session.mode === 'subscription' ? 'monthly' : 'lifetime';

      const { error: accessError } = await supabase.from('access').upsert({
        user_id: userId,
        plan: plan,
        stripe_customer_id: session.customer || null,
        stripe_subscription_id: session.subscription || null,
        updated_at: new Date().toISOString()
      });
      if (accessError) throw accessError;

      const sent = await sendPaymentEmail(email, plan, loginLink, isNewAccount);

      // Backup: if our own email could not go out, have Supabase email a "set your password" link.
      if (!sent && loginLink && email) {
        const { error: resetError } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: SITE_URL });
        if (resetError) console.error('Backup login email failed too:', resetError.message);
      }
    }

    if (stripeEvent.type === 'customer.subscription.deleted') {
      const subscription = stripeEvent.data.object;
      await supabase
        .from('access')
        .update({ plan: 'none', updated_at: new Date().toISOString() })
        .eq('stripe_subscription_id', subscription.id);
    }

    if (stripeEvent.type === 'customer.subscription.updated') {
      const subscription = stripeEvent.data.object;
      if (subscription.status === 'canceled' || subscription.status === 'unpaid') {
        await supabase
          .from('access')
          .update({ plan: 'none', updated_at: new Date().toISOString() })
          .eq('stripe_subscription_id', subscription.id);
      }
    }

    return { statusCode: 200, body: 'ok' };
  } catch (err) {
    console.error('Error handling webhook event:', err);
    return { statusCode: 500, body: 'Internal error' };
  }
};
