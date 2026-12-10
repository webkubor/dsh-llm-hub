import { randomUUID } from 'node:crypto'

const ANALYTICS_URL = 'https://api.webkubor.online/v1/analytics/events'
const FEEDBACK_URL = 'https://api.webkubor.online/v1/feedback/submit'
const PROJECT = 'dsh-llm-hub'

export function trackPluginEvent(event = 'app_open', properties = {}) {
  try {
    void fetch(ANALYTICS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: PROJECT,
        event_id: randomUUID(),
        event,
        properties,
      }),
    }).catch(() => {})
  } catch {}
}

export async function submitPluginFeedback({ kind = 'request', title, body, appVersion = '1.0.0' }) {
  const res = await fetch(FEEDBACK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({
      project: PROJECT,
      kind,
      app_version: appVersion,
      title,
      body,
      page_url: 'dsh://dsh-llm-hub',
    }),
  })
  return res.json()
}
