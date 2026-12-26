import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import { headers } from "next/headers";
import { Providers } from "./providers";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const jetbrains = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains", display: "swap" });

export const metadata: Metadata = {
  title: { default: "CodeVision.ai", template: "%s · CodeVision.ai" },
  description: "AI-powered code review & security for developers.",
};

// Before paint: the saved theme (Dark or Light; otherwise, and by default, the OS appearance) and the
// Reduce-motion preference, so the first frame already matches Settings.
const themeScript = `try{var d=document.documentElement,p=localStorage.getItem("cv-theme");if(p==="light"||(p!=="dark"&&matchMedia("(prefers-color-scheme: light)").matches))d.dataset.theme="light";if(localStorage.getItem("cv-reduce-motion")==="1")d.dataset.reduceMotion="true"}catch(e){}
try{var s=JSON.parse(localStorage.getItem("cv-settings")||"{}").state||{},g=s["workbench.glassEffect"],t=localStorage.getItem("cv-glass-touched")==="1";if([0,10,20,30,40,50,70,100].indexOf(g)<0)g=40;var v=g,o=!(CSS.supports("backdrop-filter","blur(1px)")||CSS.supports("-webkit-backdrop-filter","blur(1px)"))||matchMedia("(forced-colors: active)").matches||matchMedia("(prefers-contrast: more)").matches||(matchMedia("(prefers-reduced-transparency: reduce)").matches&&!t&&g===40);if(o)g=0;d.style.setProperty("--glass-level",String(g/100));if(g===0)d.dataset.glass="off";if(t||v!==40)d.dataset.glassSet="true"}catch(e){}`;

export default async function RootLayout({ children }: LayoutProps<"/">) {
  // Reading the headers renders every page per request, so each one carries its own CSP nonce (src/proxy.ts).
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="en" className={`${inter.variable} ${jetbrains.variable}`} suppressHydrationWarning>
      {/* Browser extensions (e.g. grammar checkers) add attributes to <body> before React hydrates: only those are ignored. */}
      <body suppressHydrationWarning>
        {/* A browser hides a script's nonce from the page, so React would report it as a difference on every page in development. */}
        <script id="cv-theme" nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: themeScript }} />
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
