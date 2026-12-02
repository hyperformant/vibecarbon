import { DockerLogs } from '@/components/admin/DockerLogs';
import { PageHeader } from '@/components/PageHeader';
import { useEnabledServices } from '@/hooks/useRunningServices';

export default function AdminLogs() {
  const { services } = useEnabledServices();
  const grafanaUrl = services.find((s) => s.id === 'monitoring')?.url;

  return (
    <>
      <PageHeader title="Logs" description="Application and audit logs" />

      <div className="flex flex-1 flex-col gap-4 overflow-hidden p-6">
        <DockerLogs grafanaUrl={grafanaUrl} />
      </div>
    </>
  );
}
