const REPO = 'https://github.com/Zekk-jpg/AgentDesk';

export const PRIVACY_URL = `${REPO}/blob/main/PRIVACY.md`;

/** Opens a new issue in the browser. Nothing from the app is filled in: issues are public. */
export const REPORT_AI_CONTENT_URL = `${REPO}/issues/new?${new URLSearchParams({
  title: 'Inappropriate AI content',
  body: [
    'What did the AI write or do that is inappropriate?',
    '',
    'Provider and model:',
    '',
    '(This page is public. Leave out personal details, keys and private project content.)'
  ].join('\n')
})}`;
