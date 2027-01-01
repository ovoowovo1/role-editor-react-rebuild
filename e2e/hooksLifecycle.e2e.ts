import { expect, test } from '@playwright/test';

type LifecycleWindow = Window & {
  countCollabListeners?: () => number;
  editorRoot?: import('react-dom/client').Root;
};

test('Strict Mode leaves one collaboration page listener and removes it on unmount', async ({ page }) => {
  // Capture the real application root in this test only.
  await page.route('**/src/main.tsx*', async route => {
    const response = await route.fetch();
    const source = await response.text();
    const body = source.replace(/([\w$.]+\.createRoot\(document\.getElementById\(["']root["']\)\))\.render\(/,
      '(window.editorRoot = $1).render(');
    expect(body).not.toBe(source);
    await route.fulfill({ response, body });
  });
  await page.addInitScript(() => {
    const active = new Set<EventListenerOrEventListenerObject>();
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);
    window.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === 'pagehide' && typeof listener === 'function' && listener.name === 'handleUnload') active.add(listener);
      add(type, listener, options);
    };
    window.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === 'pagehide') active.delete(listener);
      remove(type, listener, options);
    };
    Object.assign(window, { countCollabListeners: () => active.size });
  });
  await page.goto('/');
  await expect(page.getByTestId('collab-open-button')).toBeVisible();
  const count = () => page.evaluate(() => (window as LifecycleWindow).countCollabListeners?.());
  await expect.poll(count).toBe(1);
  await page.evaluate(() => {
    const { editorRoot } = window as LifecycleWindow;
    if (!editorRoot) throw new Error('Editor root not captured');
    editorRoot.unmount();
  });
  await expect.poll(count).toBe(0);
});
