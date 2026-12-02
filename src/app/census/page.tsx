import { CensusDashboard } from "@/components/census/CensusDashboard";
import { authors } from "@/lib/json-ld";
// Server component: the counts are read at build time and arrive with the page,
// so it renders without a fetch. The same file is downloadable at /data/census.json.
import data from "../../../public/data/census.json";

export const metadata = {
  title: "CRediT census · CRediT Matrix",
  description: `See how open-access research articles report author contributions. We searched ${(data.articles / 1e6).toFixed(1)} million Europe PMC articles for roles.`,
  alternates: { canonical: "/census" },
};

// Structured data, so the counts can show up in dataset search.
const JSON_LD = {
  "@context": "https://schema.org",
  "@type": "Dataset",
  name: "CRediT census",
  description: metadata.description,
  url: "https://credit.duinlab.nl/census",
  version: data.dataset_version,
  license: data.license,
  creator: authors,
  isBasedOn: "https://europepmc.org",
  distribution: {
    "@type": "DataDownload",
    encodingFormat: "application/json",
    contentUrl: "https://credit.duinlab.nl/data/census.json",
  },
};

export default function CensusPage() {
  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: a constant built at build time, no user input
        dangerouslySetInnerHTML={{ __html: JSON.stringify(JSON_LD) }}
      />
      <CensusDashboard data={data} />
    </>
  );
}
