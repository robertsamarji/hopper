import { llmsSource } from "@/lib/llms-source";

export const revalidate = false;

export const GET = async (): Promise<Response> => {
  const response = await llmsSource.serve("/llms.txt");

  if (response) {
    return response;
  }

  return new Response(llmsSource.index(), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
};
