export interface AnchorAliasProps {
  id: string;
}

export const AnchorAlias = ({ id }: AnchorAliasProps) => (
  <span aria-hidden="true" className="block scroll-mt-24" id={id} />
);
