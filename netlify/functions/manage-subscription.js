const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// The monthly course product in Stripe. Only subscriptions on this product are ever
// looked up or cancelled here, so a private-lesson subscription is never touched.
const COURSE_PRODUCT_ID = process.env.MONTHLY_PRODUCT_ID || 'prod_UprtR4d1S2rhOy';
const LIVE_STATUSES = ['active', 'trialing', 'past_due', 'unpaid'];

function json(statusCode, obj) {
  return { statusCode, body: JSON.stringify(obj) };
}

function isCourseSub(sub) {
  return (sub.items?.data || []).some((item) => {
    const product = item.price?.product || item.plan?.product;
    return (typeof product === 'string' ? product : product?.id) === COURSE_PRODUCT_ID;
  });
}

// Find this person's monthly course subscription in Stripe.
// 1) the id saved on their access record, 2) their saved Stripe customer, 3) their account email.
async function findCourseSubscription(accessRow, user) {
  if (accessRow.stripe_subscription_id) {
    try {
      return await stripe.subscriptions.retrieve(accessRow.stripe_subscription_id);
    } catch (err) {
      if (err?.code !== 'resource_missing') throw err;
      // The saved id no longer exists in Stripe: fall through and search again.
    }
  }

  const candidates = [];
  const seen = new Set();
  async function collect(customerId) {
    if (seen.has(customerId)) return;
    seen.add(customerId);
    const subs = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 20 });
    for (const sub of subs.data) {
      if (isCourseSub(sub)) candidates.push(sub);
    }
  }

  if (accessRow.stripe_customer_id) await collect(accessRow.stripe_customer_id);
  if (!candidates.length && user.email) {
    const customers = await stripe.customers.list({ email: user.email, limit: 10 });
    for (const c of customers.data) await collect(c.id);
  }
  if (!candidates.length) return null;

  // Prefer a live subscription, newest first.
  candidates.sort((a, b) => (b.created || 0) - (a.created || 0));
  return candidates.find((s) => LIVE_STATUSES.includes(s.status)) || candidates[0];
}

function periodEndOf(sub) {
  return sub.current_period_end || sub.items?.data?.[0]?.current_period_end || null;
}

// Remember what we found so the next request is a single lookup.
async function rememberSubscription(userId, accessRow, sub) {
  if (accessRow.stripe_subscription_id === sub.id) return;
  const { error } = await supabaseAdmin
    .from('access')
    .update({
      stripe_subscription_id: sub.id,
      stripe_customer_id: typeof sub.customer === 'string' ? sub.customer : sub.customer?.id || null,
      updated_at: new Date().toISOString()
    })
    .eq('user_id', userId);
  if (error) console.error('Could not save subscription id on access record:', error.message);
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method not allowed' };
  }

  const authHeader = event.headers['authorization'] || event.headers['Authorization'];
  const token = authHeader ? authHeader.replace('Bearer ', '') : null;
  if (!token) {
    return json(401, { error: 'Missing auth token' });
  }

  const { data: userData, error: userError } = await supabaseAdmin.auth.getUser(token);
  if (userError || !userData?.user) {
    return json(401, { error: 'Invalid session' });
  }
  const user = userData.user;
  const userId = user.id;

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return json(400, { error: 'Invalid request body' });
  }
  const action = body.action;

  const { data: accessRow, error: accessError } = await supabaseAdmin
    .from('access')
    .select('plan, stripe_subscription_id, stripe_customer_id')
    .eq('user_id', userId)
    .maybeSingle();

  if (accessError || !accessRow) {
    return json(404, { error: 'No access record found' });
  }

  if (action === 'status') {
    if (accessRow.plan !== 'monthly') {
      return json(200, { plan: accessRow.plan || 'none' });
    }
    try {
      const sub = await findCourseSubscription(accessRow, user);
      if (!sub) {
        console.error('Monthly plan but no Stripe subscription found for', userId);
        return json(200, { plan: accessRow.plan, missing_subscription: true });
      }
      await rememberSubscription(userId, accessRow, sub);
      return json(200, {
        plan: accessRow.plan,
        status: sub.status,
        cancel_at_period_end: sub.cancel_at_period_end,
        current_period_end: periodEndOf(sub),
        current_period_start: sub.current_period_start || sub.items?.data?.[0]?.current_period_start || null,
        started_at: sub.start_date
      });
    } catch (err) {
      console.error('Subscription status error:', err);
      return json(200, { plan: accessRow.plan });
    }
  }

  if (action === 'cancel') {
    if (accessRow.plan !== 'monthly') {
      return json(400, { error: 'You don’t have a monthly subscription to cancel.' });
    }
    try {
      let sub = await findCourseSubscription(accessRow, user);
      if (!sub) {
        console.error('Cancel requested but no Stripe subscription found for', userId);
        return json(404, {
          error: 'We couldn’t find your subscription. Please email hungarianwithmoses@gmail.com and we’ll cancel it for you.'
        });
      }
      await rememberSubscription(userId, accessRow, sub);

      if (sub.status === 'canceled' || sub.status === 'incomplete_expired') {
        return json(200, { success: true, already_ended: true, current_period_end: periodEndOf(sub) });
      }
      if (!sub.cancel_at_period_end) {
        sub = await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
      }
      return json(200, { success: true, current_period_end: periodEndOf(sub) });
    } catch (err) {
      console.error('Cancel subscription error:', err);
      return json(500, {
        error: 'Could not cancel the subscription right now. Please try again, or email hungarianwithmoses@gmail.com.'
      });
    }
  }

  return json(400, { error: 'Unknown action' });
};
