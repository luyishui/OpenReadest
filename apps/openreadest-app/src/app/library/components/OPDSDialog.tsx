import { clsx } from 'clsx';
import { useEnv } from '@/context/EnvContext';
import { CatalogManager } from '@/app/opds/components/CatelogManager';
import { useTranslation } from '@/hooks/useTranslation';
import Dialog from '@/components/Dialog';

interface CatalogDialogProps {
  onClose: () => void;
}

export function CatalogDialog({ onClose }: CatalogDialogProps) {
  const _ = useTranslation();
  const { appService } = useEnv();
  return (
    <Dialog
      isOpen={true}
      title={appService?.isOnlineCatalogsAccessible ? _('Online Library') : _('OPDS Catalogs')}
      onClose={onClose}
      bgClassName={'sm:!bg-black/75'}
      boxClassName='sm:!h-[620px] sm:!w-[860px] sm:!max-w-[calc(100vw-3rem)] sm:!max-h-[85vh]'
      contentClassName='!my-0 min-h-0 !px-0'
    >
      <div className={clsx('bg-base-100 flex h-full min-h-0 flex-col')}>
        <CatalogManager />
      </div>
    </Dialog>
  );
}
