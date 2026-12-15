import { Link } from 'react-router-dom';

import { buttonClass, Card, EmptyState } from '../components/ui';

export function NotFoundPage() {
  return (
    <div className="flex min-h-[50vh] items-center justify-center px-4 py-10">
      <Card className="w-full max-w-md">
        <EmptyState
          title="Page not found"
          description="That address does not match anything in CollectFlow. Check the link, or go back to the dashboard."
          action={
            <Link to="/" className={buttonClass({ variant: 'primary' })}>
              Go to CollectFlow
            </Link>
          }
        />
      </Card>
    </div>
  );
}