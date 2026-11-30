const assert = require('node:assert/strict');

(async () => {
  const { shouldSendMobilePush } = await import('../utils/mobilePushDelivery.js');
  const cases = [
    { label: 'online in a different chat receives mobile push', input: { mobilePushEnabled: true, isViewingSameChat: false }, expected: true },
    { label: 'online in the same chat also receives mobile push', input: { mobilePushEnabled: true, isViewingSameChat: true }, expected: true },
    { label: 'mobile push preference off suppresses delivery', input: { mobilePushEnabled: false, isViewingSameChat: false }, expected: false },
    { label: 'legacy account with no mobilePush field uses the enabled default', input: { isViewingSameChat: false }, expected: true },
    { label: 'same-chat status cannot override enabled mobile push', input: { mobilePushEnabled: true, isViewingSameChat: true, isAttendanceReport: false }, expected: true },
    { label: 'attendance still respects mobile push preference', input: { mobilePushEnabled: false, isViewingSameChat: true, isAttendanceReport: true }, expected: false },
  ];

  for (const testCase of cases) {
    assert.equal(shouldSendMobilePush(testCase.input), testCase.expected, testCase.label);
  }

  console.log(`PASS ${cases.length} mobile push presence/preference scenarios`);
})().catch(error => { console.error(error); process.exitCode = 1; });
