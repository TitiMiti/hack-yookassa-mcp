import Script from "next/script";

/** Mount in the public Next.js layout. Website token is a public widget ID. */
export function SupportWidget() {
  const websiteToken = process.env.NEXT_PUBLIC_SUPPORT_WEBSITE_TOKEN;
  if (!websiteToken) return null;

  return (
    <Script
      id="esse-support-widget"
      strategy="afterInteractive"
      dangerouslySetInnerHTML={{
        __html: `
          (function () {
            if (document.getElementById('esse-support-sdk')) return;
            window.chatwootSettings = {
              locale: 'ru', useBrowserLanguage: false, position: 'right',
              type: 'expanded_bubble', launcherTitle: 'Помощь с билетами'
            };
            var script = document.createElement('script');
            script.id = 'esse-support-sdk';
            script.src = 'https://ai-support.essedon.ru/packs/js/sdk.js';
            script.async = true;
            script.onload = function () {
              window.chatwootSDK.run({
                websiteToken: ${JSON.stringify(websiteToken).replace(/</g, "\\u003c")},
                baseUrl: 'https://ai-support.essedon.ru'
              });
            };
            document.head.appendChild(script);
          })();
        `,
      }}
    />
  );
}
