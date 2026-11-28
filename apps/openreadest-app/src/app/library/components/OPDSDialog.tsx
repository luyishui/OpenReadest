import { clsx } from 'clsx';
import { useCallback, useRef, useState } from 'react';
import { PiArrowLeft, PiX } from 'react-icons/pi';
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
  const [formOpen, setFormOpen] = useState(false);
  const [formTitle, setFormTitle] = useState('');
  const formBackRef = useRef<() => void>(() => {});
  const title = formOpen && formTitle ? formTitle : _('Manage sources');

  const handleFormOpenChange = useCallback(
    (open: boolean, nextTitle?: string, back?: () => void) => {
      setFormOpen(open);
      if (nextTitle !== undefined) setFormTitle(nextTitle);
      formBackRef.current = back ?? (() => {});
    },
    [],
  );

  const handleHeaderBack = () => {
    if (formOpen) {
      formBackRef.current();
    } else {
      onClose();
    }
  };

  return (
    <Dialog
      isOpen={true}
      title={appService?.isOnlineCatalogsAccessible ? title : _('OPDS Catalogs')}
      onClose={onClose}
      bgClassName={'sm:!bg-black/75'}
      boxClassName='sm:!h-[620px] sm:!w-[860px] sm:!max-w-[calc(100vw-3rem)] sm:!max-h-[85vh]'
      contentClassName='source-manager-scroll !my-0 min-h-0 !px-0'
      header={
        <div className='-mx-2 relative flex h-11 w-full items-center border-b border-base-content/10 px-2'>
          <button
            type='button'
            aria-label={_('Back')}
            onClick={handleHeaderBack}
            className='btn btn-ghost relative z-10 -ml-1 h-8 min-h-8 w-8 p-0 sm:hidden'
          >
            <PiArrowLeft className='h-5 w-5' />
          </button>
          <h2 className='pointer-events-none absolute inset-x-12 truncate text-center text-base font-semibold'>
            {appService?.isOnlineCatalogsAccessible ? title : _('OPDS Catalogs')}
          </h2>
          <button
            type='button'
            aria-label={_('Close')}
            onClick={onClose}
            className='bg-base-300/65 btn btn-ghost relative z-10 ml-auto hidden h-6 min-h-6 w-6 rounded-full p-0 sm:flex'
          >
            <PiX className='h-4 w-4' />
          </button>
        </div>
      }
    >
      <div className={clsx('bg-base-100 flex h-full min-h-0 flex-col')}>
        <CatalogManager onFormOpenChange={handleFormOpenChange} />
      </div>
    </Dialog>
  );
}
