import type { Metadata } from "next";
import { Nav } from "../../components/nav";
import { Footer } from "../../components/footer";
import { PlaygroundLoader } from "../../components/playground/playground-loader";

export const metadata: Metadata = {
  title: "Iris Playground — Try Agent Eval in Your Browser",
  description:
    "Interactive demo: spot PII leaks in agent output, compare agent quality scores, explore the eval dashboard. No install, no signup.",
  alternates: { canonical: "https://iris-eval.com/playground" },
  openGraph: {
    title: "Iris Playground — Try Agent Eval in Your Browser",
    description:
      "Interactive demo: spot PII leaks in agent output, compare agent quality scores, explore the eval dashboard.",
    url: "https://iris-eval.com/playground",
    type: "website",
    images: ["/og-playground.png?v=2"],
  },
  twitter: {
    card: "summary_large_image",
    title: "Iris Playground — Try Agent Eval in Your Browser",
    description:
      "Spot PII leaks. Compare agent scores. Explore the eval dashboard. No install.",
    images: ["/og-playground.png?v=2"],
    site: "@iris_eval",
  },
};

const jsonLd = {
  "@context": "https://schema.org",
  "@type": "WebApplication",
  name: "Iris Playground",
  description:
    "Interactive demo: spot PII leaks in agent output, compare agent quality scores, explore the eval dashboard.",
  url: "https://iris-eval.com/playground",
  applicationCategory: "DeveloperApplication",
  operatingSystem: "Any",
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
};

export default function PlaygroundPage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <Nav />
      <main>
        <PlaygroundLoader />
      </main>
      <Footer />
    </>
  );
}
